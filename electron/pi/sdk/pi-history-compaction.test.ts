import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import {
  ChatCompletionsInputError,
  MAX_CHAT_COMPLETIONS_MESSAGES,
  normalizeChatCompletionsPayload,
  prepareChatCompletionsHistory,
  summarizeChatCompletionsMessages,
  validateChatCompletionsMessages,
} from './chat-completions'
import {
  normalizeMessagesPayload,
  prepareMessagesHistory,
  summarizeMessagesPayload,
  validateMessagesPayload,
} from './claude-messages'
import { guardGatewayResponse, type GatewayResponseFailure } from './gateway-response'
import {
  boundMessagesForCompaction,
  compactToolResultHistory,
  computeWireFingerprint,
  RejectedRequestGuard,
  safeguardCompactionPreparation,
  sanitizeSessionMessages,
} from './pi-history-compaction'
import { PiCodingAgentAdapter, sdkContextOverflow, type PiMessage } from './pi-coding-agent-adapter'
import { CURRENT_TIME_TOOL_NAME } from './pi-current-time'
import { flushGatewayProtocolCache, loadGatewayProtocolConfig, resetGatewayProtocolConfig } from '../../common/gateway-protocol-config'
import type { ResponsesCallObservation } from './responses-call-id'

const emptyUsage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function assistantToolMessage(
  ids: readonly string[],
  overrides: Partial<Extract<PiMessage, { role: 'assistant' }>> = {},
): Extract<PiMessage, { role: 'assistant' }> {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'sep-gateway',
    model: 'gemini-2.5-pro',
    timestamp: 1000,
    stopReason: 'toolUse',
    usage: emptyUsage,
    content: ids.map((id, i) => ({
      type: 'toolCall' as const,
      id,
      name: `tool_${i}`,
      arguments: { step: i },
    })),
    ...overrides,
  }
}

function toolResultMessage(
  toolCallId: string,
  text = 'ok',
  overrides: Partial<Extract<PiMessage, { role: 'toolResult' }>> = {},
): Extract<PiMessage, { role: 'toolResult' }> {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'tool_0',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 1001,
    ...overrides,
  }
}

describe('chat-completions & messages tool_call_id pairing and pruning', () => {
  it('repairs empty, whitespace, invalid, and duplicate native toolCall IDs in FIFO order', () => {
    const model = { id: 'gemini-2.5-pro', provider: 'sep-gateway' }
    const history: PiMessage[] = [
      { role: 'user', content: 'run tools', timestamp: 900 },
      assistantToolMessage(['', '', 'dup_id', 'dup_id', 'bad:id/1']),
      toolResultMessage('', 'first empty'),
      toolResultMessage('', 'second empty'),
      toolResultMessage('dup_id', 'first dup'),
      toolResultMessage('dup_id', 'second dup'),
      toolResultMessage('bad:id/1', 'bad chars'),
    ]

    const prepared = prepareChatCompletionsHistory(history, model)
    const assistant = prepared[1] as Extract<PiMessage, { role: 'assistant' }>
    const callIds = assistant.content
      .filter((part): part is Extract<typeof part, { type: 'toolCall' }> => part.type === 'toolCall')
      .map(part => part.id)
    const resultIds = prepared.slice(2).map(msg => (msg as Extract<PiMessage, { role: 'toolResult' }>).toolCallId)

    assert.equal(new Set(callIds).size, 5)
    assert.ok(callIds.every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)))
    assert.deepEqual(resultIds, callIds)
    assert.equal(callIds[2], 'dup_id')
    assert.notEqual(callIds[3], 'dup_id')
  })

  it('synthesizes missing tool results for unanswered assistant tool_calls and strips orphan tools', () => {
    const repairs: Array<Record<string, unknown>> = []
    const normalized = normalizeChatCompletionsPayload({
      model: 'gemini-2.5-pro',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
        { role: 'tool', content: 'orphan without id' },
        { role: 'tool', tool_call_id: 'stale_id', content: 'orphan with stale id' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'tc_1', type: 'function', function: { name: 'read', arguments: '{}' } },
            { id: 'tc_2', type: 'function', function: { name: 'grep', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'read ok' },
        { role: 'user', content: 'next turn' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'tc_3', type: 'function', function: { name: 'ls', arguments: '{}' } },
          ],
        },
      ],
    }, { onRepair: summary => repairs.push({ ...summary }) })

    const msgs = normalized.messages as Array<Record<string, unknown>>
    validateChatCompletionsMessages(msgs)
    assert.equal(repairs.length, 1)
    assert.equal(repairs[0]?.droppedOrphanTools, 2)
    assert.equal(repairs[0]?.synthesizedMissingTools, 2)

    const toolMessages = msgs.filter(m => m.role === 'tool')
    assert.deepEqual(toolMessages.map(m => m.tool_call_id), ['tc_1', 'tc_2', 'tc_3'])
    const summary = summarizeChatCompletionsMessages(msgs)
    assert.equal(summary.missingToolCallIdCount, 0)
    assert.deepEqual(summary.unmatchedCallTraces, [])
    assert.deepEqual(summary.orphanToolTraces, [])
  })

  it('prunes >510 messages on atomic assistant+tool boundaries without breaking tool_call_id pairing', () => {
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: 'system instructions' },
      { role: 'user', content: 'start long session' },
    ]
    for (let i = 0; i < 300; i++) {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }],
      })
      messages.push({
        role: 'tool',
        tool_call_id: `call_${i}`,
        content: `result_${i}`,
      })
    }

    let prunedCount = 0
    const normalized = normalizeChatCompletionsPayload(
      { model: 'gemini-2.5-pro', messages },
      { onRepair: r => { prunedCount = r.prunedMessages } },
    )
    const out = normalized.messages as Array<Record<string, unknown>>
    assert.ok(out.length <= MAX_CHAT_COMPLETIONS_MESSAGES)
    assert.ok(prunedCount > 0)
    assert.equal(out[0]?.role, 'system')
    assert.equal(out[1]?.role, 'user')
    assert.equal((out.at(-1) as { tool_call_id?: string })?.tool_call_id, 'call_299')
    validateChatCompletionsMessages(out)
  })

  it('rejects broken message arrays directly in validateChatCompletionsMessages', () => {
    assert.throws(
      () => validateChatCompletionsMessages([{ role: 'tool', content: 'no id' }]),
      (error: unknown) => error instanceof ChatCompletionsInputError && error.code === 'tool_call_id_invalid',
    )
    assert.throws(
      () => validateChatCompletionsMessages([
        { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'user', content: 'missing tool result' },
      ]),
      (error: unknown) => error instanceof ChatCompletionsInputError && error.code === 'tool_call_id_unmatched',
    )
  })

  it('repairs Claude Messages empty/duplicate toolCall IDs, orphan tool_result, and missing tool_result', () => {
    const history: PiMessage[] = [
      { role: 'user', content: 'hi', timestamp: 1 },
      assistantToolMessage(['', 'dup', 'dup'], { api: 'anthropic-messages', model: 'claude-sonnet-4' }),
      toolResultMessage('', 'r1'),
      toolResultMessage('dup', 'r2'),
      toolResultMessage('dup', 'r3'),
    ]
    const prepared = prepareMessagesHistory(history, { id: 'claude-sonnet-4', provider: 'sep-gateway' })
    const assistant = prepared[1] as Extract<PiMessage, { role: 'assistant' }>
    const ids = assistant.content
      .filter((p): p is Extract<typeof p, { type: 'toolCall' }> => p.type === 'toolCall')
      .map(p => p.id)
    assert.equal(new Set(ids).size, 3)
    assert.deepEqual(
      prepared.slice(2).map(m => (m as Extract<PiMessage, { role: 'toolResult' }>).toolCallId),
      ids,
    )

    let repaired: Record<string, unknown> | undefined
    const payload = normalizeMessagesPayload({
      model: 'claude-sonnet-4',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan', content: 'drop me' }, { type: 'text', text: 'start' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }, { type: 'tool_use', id: 'tu_2', name: 'ls', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
      ],
    }, { onRepair: r => { repaired = { ...r } } }) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }

    validateMessagesPayload(payload)
    assert.deepEqual(repaired, { droppedOrphanToolResults: 1, synthesizedMissingToolResults: 1, droppedInvalidToolUses: 0 })
    const summary = summarizeMessagesPayload(payload)
    assert.equal(summary.missingIdCount, 0)
    assert.deepEqual(summary.unmatchedUseTraces, [])
    assert.deepEqual(summary.orphanResultTraces, [])
  })
})

describe('chat/completions SSE tool_call_id guard', () => {
  const sseHeaders = { 'content-type': 'text/event-stream' }
  const encodeSse = (frames: readonly Record<string, unknown>[]) =>
    `${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`

  it('recovers late tool_call_id, synthesizes missing tool_call_id, and deduplicates colliding IDs', async () => {
    const observations: ResponsesCallObservation[] = []
    const body = encodeSse([
      {
        id: 'c1',
        choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: '', type: 'function', function: { name: 'read', arguments: '' } }] }, finish_reason: null }],
      },
      {
        id: 'c1',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_late_0', function: { arguments: '{}' } }] }, finish_reason: null }],
      },
      {
        id: 'c1',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: '', type: 'function', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }],
      },
      {
        id: 'c1',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: 'call_late_0', type: 'function', function: { name: 'grep', arguments: '{}' } }] }, finish_reason: null }],
      },
      {
        id: 'c1',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      },
    ])

    const guarded = await guardGatewayResponse(new Response(body, { headers: sseHeaders }), {
      protocol: 'chat/completions',
      sdkOverflow: sdkContextOverflow,
      onFailure: (f: GatewayResponseFailure) => assert.fail(`unexpected failure: ${f.diagnostic.message}`),
      onCallIdObservation: obs => observations.push(obs),
    })

    const wire = await guarded.text()
    const chunks = wire.trim().split('\n\n')
      .filter(frame => frame !== 'data: [DONE]')
      .map(frame => JSON.parse(frame.slice(6)) as { choices?: Array<{ delta?: { tool_calls?: Array<{ index: number; id?: string }> } }> })

    const firstIdsByIndex = new Map<number, string>()
    for (const chunk of chunks) {
      for (const tc of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
        if (!firstIdsByIndex.has(tc.index) && tc.id) firstIdsByIndex.set(tc.index, tc.id)
      }
    }

    assert.equal(firstIdsByIndex.get(0), 'call_late_0')
    assert.match(firstIdsByIndex.get(1) ?? '', /^csep_tc_[a-f0-9]+_1$/)
    assert.match(firstIdsByIndex.get(2) ?? '', /^csep_tc_[a-f0-9]+_2$/)
    assert.equal(new Set(firstIdsByIndex.values()).size, 3)
    assert.ok(observations.some(o => o.callIdState === 'duplicate' && o.recovered))
    assert.ok(observations.some(o => o.callIdState === 'missing' && o.recovered))
  })
})

describe('pi-history-compaction safeguards and rejected request guard', () => {
  it('sanitizes errored assistants, orphaned toolResults, empty IDs, and unanswered calls', () => {
    const messages: PiMessage[] = [
      { role: 'user', content: 'start', timestamp: 1 },
      assistantToolMessage(['err_call'], { stopReason: 'error', errorMessage: 'boom' }),
      toolResultMessage('err_call', 'stale orphan'),
      assistantToolMessage(['', 'keep_1']),
      toolResultMessage('', 'empty paired'),
      { role: 'user', content: 'continue', timestamp: 2 },
    ]
    const { messages: clean, repaired } = sanitizeSessionMessages(messages)
    assert.equal(repaired.skippedErroredAssistants, 1)
    assert.equal(repaired.droppedOrphanToolResults, 1)
    assert.equal(repaired.repairedToolCallIds, 1)
    assert.equal(repaired.synthesizedMissingToolResults, 1)
    assert.equal(clean.length, 5)
    const assistant = clean[1] as Extract<PiMessage, { role: 'assistant' }>
    const callIds = assistant.content.filter(p => p.type === 'toolCall').map(p => p.id)
    assert.equal(callIds[1], 'keep_1')
    assert.match(callIds[0]!, /^csep_hist_\d+$/)
    assert.equal((clean[2] as Extract<PiMessage, { role: 'toolResult' }>).toolCallId, callIds[0])
    assert.equal((clean[3] as Extract<PiMessage, { role: 'toolResult' }>).toolCallId, 'keep_1')
  })

  it('folds older large toolResults above soft budget without dropping any toolCallId', () => {
    const messages: PiMessage[] = [{ role: 'user', content: 'analyze files', timestamp: 1 }]
    for (let i = 0; i < 8; i++) {
      messages.push(assistantToolMessage([`call_${i}`]))
      messages.push(toolResultMessage(`call_${i}`, `turn_${i}_` + '中文内容测试数据'.repeat(6000)))
    }

    const res = compactToolResultHistory(messages, { softBudgetTokens: 20_000, keepRecentToolTurns: 2 })
    assert.ok(res.compactedToolResults === 6)
    assert.ok(res.estimatedTokensAfter < res.estimatedTokensBefore)
    assert.equal(res.messages.length, messages.length)
    // All toolCallIds remain verbatim; newest 2 tool turns stay untouched.
    const toolResults = res.messages.filter((m): m is Extract<PiMessage, { role: 'toolResult' }> => m.role === 'toolResult')
    assert.deepEqual(toolResults.map(t => t.toolCallId), Array.from({ length: 8 }, (_, i) => `call_${i}`))
    assert.match((toolResults[0]!.content[0] as { text: string }).text, /较早工具输出已折叠/)
    assert.doesNotMatch((toolResults[7]!.content[0] as { text: string }).text, /较早工具输出已折叠/)
  })

  it('safeguards compaction preparation against orphan tool cut-points and oversized summary inputs', () => {
    const hugeArgs = { script: 'x'.repeat(250_000) }
    const hugeMessages: PiMessage[] = [
      { role: 'user', content: 'goal ' + 'a'.repeat(50_000), timestamp: 1 },
      ...Array.from({ length: 40 }, (_, i): PiMessage => assistantToolMessage([`c_${i}`], {
        content: [{ type: 'toolCall', id: `c_${i}`, name: 'run_python', arguments: hugeArgs }],
      })),
    ]
    const bounded = boundMessagesForCompaction(hugeMessages, 30_000)
    assert.equal(bounded.changed, true)
    assert.ok(JSON.stringify(bounded.messages).length < 45_000)

    const entries: SessionEntry[] = [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-12-30T05:00:00Z', message: { role: 'user', content: 'go', timestamp: 1 } },
      { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-12-30T05:00:01Z', message: assistantToolMessage(['c1']) },
      { type: 'message', id: 'e3', parentId: 'e2', timestamp: '2026-12-30T05:00:02Z', message: toolResultMessage('c1', 'big') },
      { type: 'message', id: 'e4', parentId: 'e3', timestamp: '2026-12-30T05:00:03Z', message: { role: 'user', content: 'follow up', timestamp: 2 } },
    ]
    const preparation = {
      firstKeptEntryId: 'e3',
      messagesToSummarize: hugeMessages,
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 1_062_051,
      previousSummary: 's'.repeat(50_000),
      fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    }
    const summary = safeguardCompactionPreparation({ preparation, branchEntries: entries })
    assert.equal(summary.adjustedCutPoint, true)
    assert.equal(preparation.firstKeptEntryId, 'e4')
    assert.equal(summary.boundedHistoryMessages, true)
    assert.equal(summary.boundedPreviousSummary, true)
    assert.ok((preparation.previousSummary?.length ?? 0) <= 32_000)
  })

  it('circuit-breaks identical rejected payloads while allowing changed payloads or cleared sessions', () => {
    const guard = new RejectedRequestGuard()
    const fp1 = computeWireFingerprint('chat/completions', { model: 'm', messages: [{ role: 'user', content: 'bad' }] })
    const fp2 = computeWireFingerprint('chat/completions', { model: 'm', messages: [{ role: 'user', content: 'fixed' }] })
    const fpCompaction = computeWireFingerprint('chat/completions', { model: 'm', messages: [{ role: 'user', content: 'compact-fail' }] })
    guard.recordFailure('chat/completions', fp1, 'SERVICE_UNAVAILABLE')
    assert.equal(guard.blockedReason('chat/completions', fp1), undefined)

    guard.recordFailure('chat/completions', fp1, 'MODEL_INVALID_REQUEST')
    guard.recordFailure('chat/completions', fpCompaction, 'MODEL_CONTEXT_EXCEEDED')
    // An interleaved compaction failure must not evict the rejected execution fingerprint.
    assert.equal(guard.blockedReason('chat/completions', fp1), 'MODEL_INVALID_REQUEST')
    assert.equal(guard.blockedReason('chat/completions', fpCompaction), 'MODEL_CONTEXT_EXCEEDED')
    assert.equal(guard.blockedReason('chat/completions', fp2), undefined)
    assert.equal(guard.blockedReason('messages', fp1), undefined)

    guard.clear()
    assert.equal(guard.blockedReason('chat/completions', fp1), undefined)
  })

  it('repairs pipe-prefixed malformed toolCallIds, walks back trailing orphan cut-points, and truncates huge toolArgs/user turns under hard budget', () => {
    const { messages: repairedPipe, repaired } = sanitizeSessionMessages([
      { role: 'user', content: 'hi', timestamp: 1 },
      assistantToolMessage(['|fc_only']),
      toolResultMessage('|fc_only', 'ok'),
    ])
    assert.equal(repaired.repairedToolCallIds, 1)
    const callId = (repairedPipe[1] as Extract<PiMessage, { role: 'assistant' }>).content.find(p => p.type === 'toolCall')?.id ?? ''
    assert.ok(callId && !callId.startsWith('|'))
    assert.equal((repairedPipe[2] as Extract<PiMessage, { role: 'toolResult' }>).toolCallId, callId)

    const tailEntries: Extract<SessionEntry, { type: 'message' }>[] = [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-12-30T05:00:00Z', message: { role: 'user', content: 'go', timestamp: 1 } },
      { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-12-30T05:00:01Z', message: assistantToolMessage(['c1']) },
      { type: 'message', id: 'e3', parentId: 'e2', timestamp: '2026-12-30T05:00:02Z', message: toolResultMessage('c1', 'big') },
    ]
    const tailPrep = {
      firstKeptEntryId: 'e3',
      messagesToSummarize: [tailEntries[0]!.message, tailEntries[1]!.message],
      turnPrefixMessages: [],
      isSplitTurn: false,
    }
    const tailSummary = safeguardCompactionPreparation({ preparation: tailPrep, branchEntries: tailEntries })
    assert.equal(tailSummary.adjustedCutPoint, true)
    assert.equal(tailPrep.firstKeptEntryId, 'e2')
    assert.equal(tailPrep.messagesToSummarize.length, 1)

    const hugeHistory: PiMessage[] = [
      { role: 'user', content: 'old huge paste ' + '中'.repeat(30_000), timestamp: 1 },
      assistantToolMessage(['c_huge'], {
        content: [{ type: 'toolCall', id: 'c_huge', name: 'write', arguments: { content: 'a'.repeat(120_000) } }],
      }),
      toolResultMessage('c_huge', 'written'),
      { role: 'user', content: 'latest user ask', timestamp: 2 },
    ]
    const compacted = compactToolResultHistory(hugeHistory, {
      softBudgetTokens: 1_000,
      hardBudgetTokens: 5_000,
      overheadTokens: 2_000,
      emergencyUserMessageMaxChars: 4_000,
    })
    assert.equal(compacted.truncatedUsers, 1)
    assert.equal(compacted.truncatedToolArgs, 1)
    assert.equal((compacted.messages[3] as Extract<PiMessage, { role: 'user' }>).content, 'latest user ask')
    assert.equal((compacted.messages[2] as Extract<PiMessage, { role: 'toolResult' }>).toolCallId, 'c_huge')
  })
})

describe('end-to-end PiCodingAgentAdapter regressions for overflow compaction and tool_call_id failures', () => {
  const sse = (frames: readonly Record<string, unknown>[]) =>
    `${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`

  it('recovers from upstream chat/completions missing tool_call_id and corrupted resumed history', { timeout: 20_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'csep-tool-id-e2e-'))
    await loadGatewayProtocolConfig(root)
    const sessionDir = join(root, 'sessions')
    await mkdir(sessionDir)

    const saved = SessionManager.create(root, sessionDir)
    saved.appendMessage({ role: 'user', content: 'earlier turn', timestamp: 1 })
    saved.appendMessage(assistantToolMessage(['', 'unanswered_call'], { model: 'gemini-2.5-pro' }))
    saved.appendMessage(toolResultMessage('', 'empty id result'))
    saved.appendMessage(toolResultMessage('stale_orphan_id', 'must be dropped'))

    const receivedPayloads: Array<{ messages: Array<Record<string, unknown>> }> = []
    let turn = 0
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw) as { messages: Array<Record<string, unknown>> }
      validateChatCompletionsMessages(body.messages)
      receivedPayloads.push(body)

      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (++turn === 1) {
        // Upstream omits tool_calls[].id on the SSE stream!
        res.end(sse([
          {
            id: 'chat_1',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: '', type: 'function', function: { name: CURRENT_TIME_TOOL_NAME, arguments: '{"timezone":"UTC"}' } }] }, finish_reason: null }],
          },
          { id: 'chat_1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]))
      } else {
        res.end(sse([
          { id: 'chat_2', choices: [{ index: 0, delta: { role: 'assistant', content: '一切正常' }, finish_reason: null }] },
          { id: 'chat_2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]))
      }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')

    const adapter = new PiCodingAgentAdapter()
    const session = await adapter.createSession({
      runId: 'tool-id-e2e',
      enterpriseId: 'ent-1',
      modelId: 'gemini-2.5-pro',
      gatewayProtocols: ['chat/completions'],
      gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
      workspaceDir: root,
      agentDir: join(root, 'agent'),
      sessionDir,
      resumeSessionFile: saved.getSessionFile(),
      getAccessToken: async () => 'test-employment-token',
      authorizeTool: async () => false,
      disableSkills: true,
      mcpServers: [],
    })
    t.after(async () => {
      await session.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await flushGatewayProtocolCache()
      resetGatewayProtocolConfig()
      await rm(root, { recursive: true, force: true })
    })

    await session.prompt('查询当前时间')
    assert.deepEqual(session.getSettledResponse?.(), { text: '一切正常', stopReason: 'stop' })
    assert.equal(receivedPayloads.length, 2)
    // Verify the second request carried the synthesized non-empty tool_call_id from turn 1.
    const secondTools = receivedPayloads[1]!.messages.filter(m => m.role === 'tool')
    assert.ok(secondTools.length >= 3)
    assert.ok(secondTools.every(m => typeof m.tool_call_id === 'string' && m.tool_call_id.length > 0))
  })

  it('does not retry a proxy-wrapped 502 tool_call_id validation rejection', { timeout: 20_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'csep-no-retry-tool-id-'))
    await loadGatewayProtocolConfig(root)
    const sessionDir = join(root, 'sessions')
    await mkdir(sessionDir)

    let requestCount = 0
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      requestCount++
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: {
          code: 'UPSTREAM_ERROR',
          message: 'messages.14.tool_call_id: 工具结果必须提供 tool_call_id',
        },
      }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')

    const adapter = new PiCodingAgentAdapter()
    const session = await adapter.createSession({
      runId: 'no-retry-tool-id',
      enterpriseId: 'ent-1',
      modelId: 'gemini-2.5-pro',
      gatewayProtocols: ['chat/completions'],
      gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
      workspaceDir: root,
      agentDir: join(root, 'agent'),
      sessionDir,
      getAccessToken: async () => 'test-employment-token',
      authorizeTool: async () => false,
      disableSkills: true,
      mcpServers: [],
    })
    t.after(async () => {
      await session.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await flushGatewayProtocolCache()
      resetGatewayProtocolConfig()
      await rm(root, { recursive: true, force: true })
    })

    const retries: unknown[] = []
    session.subscribe(event => {
      if (event.type === 'auto_retry_start') retries.push(event)
    })

    await session.prompt('test bad tool error')
    assert.equal(requestCount, 1)
    assert.equal(retries.length, 0)
  })

  it('bounds compaction summary input after 1,048,576 overflow and recovers with valid paired history', { timeout: 20_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'csep-overflow-compact-'))
    await loadGatewayProtocolConfig(root)
    const sessionDir = join(root, 'sessions')
    await mkdir(sessionDir)

    const saved = SessionManager.create(root, sessionDir)
    saved.appendMessage({ role: 'user', content: 'long task ' + 'u'.repeat(30_000), timestamp: 1 })
    for (let i = 0; i < 12; i++) {
      saved.appendMessage(assistantToolMessage([`call_${i}`], {
        model: 'gemini-2.5-pro',
        content: [{ type: 'toolCall', id: `call_${i}`, name: CURRENT_TIME_TOOL_NAME, arguments: { payload: 'a'.repeat(30_000) } }],
      }))
      saved.appendMessage(toolResultMessage(`call_${i}`, 'result ' + 'b'.repeat(10_000)))
    }

    let executionCalls = 0
    let compactionCalls = 0
    let compactionBodyLength = 0
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content?: unknown }> }
      validateChatCompletionsMessages(body.messages)
      const isSummary = body.messages.some(m => m.role === 'system' && String(m.content).includes('context summarization assistant'))
      if (isSummary) {
        compactionCalls++
        compactionBodyLength = raw.length
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse([
          { id: 'sum_1', choices: [{ index: 0, delta: { role: 'assistant', content: '## Goal\nFinish task.' }, finish_reason: null }] },
          { id: 'sum_1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]))
        return
      }
      executionCalls++
      if (executionCalls === 1) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: { message: 'The input token count (1062051) exceeds the maximum number of tokens allowed (1048576)' },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([
        { id: 'ok_1', choices: [{ index: 0, delta: { role: 'assistant', content: '压缩恢复完成' }, finish_reason: null }] },
        { id: 'ok_1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')

    const adapter = new PiCodingAgentAdapter()
    const session = await adapter.createSession({
      runId: 'overflow-compact-e2e',
      enterpriseId: 'ent-1',
      modelId: 'gemini-2.5-pro',
      gatewayProtocols: ['chat/completions'],
      gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
      workspaceDir: root,
      agentDir: join(root, 'agent'),
      sessionDir,
      resumeSessionFile: saved.getSessionFile(),
      getAccessToken: async () => 'test-employment-token',
      authorizeTool: async () => false,
      disableSkills: true,
      mcpServers: [],
    })
    t.after(async () => {
      await session.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await flushGatewayProtocolCache()
      resetGatewayProtocolConfig()
      await rm(root, { recursive: true, force: true })
    })

    await session.prompt('继续完成')
    assert.deepEqual(session.getSettledResponse?.(), { text: '压缩恢复完成', stopReason: 'stop' })
    assert.equal(executionCalls, 2)
    assert.ok(compactionCalls >= 1)
    // Raw history had >400k chars of tool arguments alone; bounded compaction summary stays well under cap.
    assert.ok(compactionBodyLength < 220_000, `compaction body too large: ${compactionBodyLength}`)
  })
})
