import { randomUUID } from 'node:crypto'
import type { PiMessage } from './pi-coding-agent-adapter'
import { callIdTrace, type ResponsesCallObservation } from './responses-call-id'

const MAX_TOOL_CALL_ID_LENGTH = 64
const MAX_SEP_TOOL_CALL_ID_LENGTH = 128
const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9_-]{1,64}$/
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant', 'tool'])
// Leave headroom for client-privacy system prompt injection before SEP's 512-message schema cap.
export const MAX_CHAT_COMPLETIONS_MESSAGES = 510
const SEP_MAX_CHAT_COMPLETIONS_MESSAGES = 512
const SYNTHETIC_TOOL_RESULT_TEXT = '(no tool output)'
const PRUNED_HISTORY_NOTICE = '[较早的部分对话与工具调用已因消息条数上限省略，以下保留最近完整交互。]'

export interface ChatCompletionsRepairSummary {
  droppedOrphanTools: number
  synthesizedMissingTools: number
  droppedInvalidToolCalls: number
  prunedMessages: number
}

export class ChatCompletionsInputError extends Error {
  constructor(
    message: string,
    readonly code: 'tool_call_id_invalid' | 'tool_call_id_duplicate' | 'tool_call_id_unmatched' | 'messages_limit_exceeded',
  ) {
    super(message)
  }
}

export class ChatCompletionsCallError extends Error {
  constructor(
    message: string,
    readonly state: ResponsesCallObservation['callIdState'] = 'invalid',
    readonly outputIndex?: number,
    readonly callId?: string,
  ) {
    super(message)
  }
}

function isValidWireToolCallId(value: unknown, maxLength = MAX_SEP_TOOL_CALL_ID_LENGTH): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value === value.trim()
    && !/^(?:undefined|null)$/i.test(value)
    && !value.includes('|')
}

function normalizeToolCallId(rawId: string, usedIds: Set<string>, nextCounter: () => number): string {
  const trimmed = rawId.trim()
  const base = trimmed.includes('|') ? trimmed.slice(0, trimmed.indexOf('|')).trim() : trimmed
  if (SAFE_TOOL_CALL_ID.test(base) && !/^(?:undefined|null)$/i.test(base) && !usedIds.has(base)) {
    usedIds.add(base)
    return base
  }
  let candidate: string
  do { candidate = `csep_chat_${nextCounter()}` } while (usedIds.has(candidate))
  usedIds.add(candidate)
  return candidate
}

/**
 * Prepare a request copy of conversation history for OpenAI Chat Completions:
 * - Preserves native openai-completions reasoning_content blocks for the same model.
 * - Strips foreign thinking/reasoning signatures and thoughtSignature metadata so SEP's
 *   strict ChatCompletionMessageSchema never rejects unknown keys.
 * - Normalizes missing/empty, duplicate, foreign Responses pipe IDs (`call_x|fc_x`), or
 *   oversized/unsafe tool call IDs and keeps assistant toolCall / toolResult IDs strictly paired.
 */
export function prepareChatCompletionsHistory(
  messages: readonly PiMessage[],
  model: { id: string; provider: string },
): PiMessage[] {
  const usedIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue
    const native = message.api === 'openai-completions' && message.provider === model.provider && message.model === model.id
    if (!native) continue
    for (const part of message.content) {
      if (part.type === 'toolCall' && SAFE_TOOL_CALL_ID.test(part.id) && !/^(?:undefined|null)$/i.test(part.id)) {
        usedIds.add(part.id)
      }
    }
  }

  let currentTurnQueues = new Map<string, string[]>()
  let nextId = 0
  const nextCounter = () => ++nextId

  return messages.map(message => {
    if (message.role === 'toolResult') {
      const rawKey = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      const queue = currentTurnQueues.get(rawKey)
      const mapped = queue?.shift()
      if (queue && queue.length === 0) currentTurnQueues.delete(rawKey)
      if (mapped !== undefined && mapped !== message.toolCallId) {
        return { ...message, toolCallId: mapped }
      }
      return message
    }

    if (message.role !== 'assistant') {
      currentTurnQueues = new Map()
      return message
    }

    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      currentTurnQueues = new Map()
      return message
    }

    currentTurnQueues = new Map()
    const seenInTurn = new Set<string>()
    const native = message.api === 'openai-completions' && message.provider === model.provider && message.model === model.id
    const nextContent: typeof message.content = []

    for (const part of message.content) {
      if (part.type === 'thinking') {
        // SEP ChatCompletionMessageSchema only permits `reasoning_content`; Pi writes assistantMsg[thinkingSignature].
        if (!native) continue
        const sig = part.thinkingSignature
        if (sig && sig !== 'reasoning_content') continue
        nextContent.push(sig ? part : { ...part, thinkingSignature: 'reasoning_content' })
        continue
      }
      if (part.type !== 'toolCall') {
        nextContent.push(part)
        continue
      }

      const rawId = typeof part.id === 'string' ? part.id : ''
      const sanitizedPart = 'thoughtSignature' in part && part.thoughtSignature !== undefined
        ? { ...part, thoughtSignature: undefined }
        : part

      let assignedId: string
      if (
        native
        && rawId.length > 0
        && rawId.length <= MAX_TOOL_CALL_ID_LENGTH
        && SAFE_TOOL_CALL_ID.test(rawId)
        && !/^(?:undefined|null)$/i.test(rawId)
        && !seenInTurn.has(rawId)
      ) {
        assignedId = rawId
      } else {
        assignedId = normalizeToolCallId(rawId, usedIds, nextCounter)
      }
      seenInTurn.add(assignedId)
      usedIds.add(assignedId)
      const queue = currentTurnQueues.get(rawId)
      if (queue) queue.push(assignedId)
      else currentTurnQueues.set(rawId, [assignedId])

      nextContent.push(assignedId === sanitizedPart.id ? sanitizedPart : { ...sanitizedPart, id: assignedId })
    }

    return {
      ...message,
      api: 'openai-completions' as const,
      provider: model.provider,
      model: model.id,
      content: nextContent,
    }
  })
}

function flattenTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      if (item) parts.push(item)
    } else if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
      if (item.text) parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function sanitizeUserContentParts(content: unknown[]): unknown[] {
  const parts: unknown[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const part = item as Record<string, unknown>
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && part.image_url && typeof part.image_url === 'object') {
      const img = part.image_url as Record<string, unknown>
      if (typeof img.url === 'string' && img.url) {
        parts.push({
          type: 'image_url',
          image_url: {
            url: img.url,
            ...(typeof img.detail === 'string' && ['auto', 'low', 'high'].includes(img.detail) ? { detail: img.detail } : {}),
          },
        })
      }
    }
  }
  return parts
}

function sanitizeToolDefinition(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  const fn = item.type === 'function' && item.function && typeof item.function === 'object'
    ? item.function as Record<string, unknown>
    : typeof item.name === 'string'
      ? item
      : undefined
  if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return undefined
  return {
    type: 'function',
    function: {
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      ...(fn.parameters && typeof fn.parameters === 'object' ? { parameters: fn.parameters } : {}),
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    },
  }
}

export function chatCompletionsSubmissionTool(tool: {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    },
  }
}

/**
 * Group normalized messages into atomic turn units so pruning never splits an
 * assistant `tool_calls` message from its paired `tool` result messages.
 */
function pruneMessagesWithinLimit(
  messages: readonly Record<string, unknown>[],
  maxMessages: number,
): { messages: Record<string, unknown>[]; pruned: number } {
  if (messages.length <= maxMessages) return { messages: [...messages], pruned: 0 }

  let leadingSystemCount = 0
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]?.role === 'system') {
    leadingSystemCount++
  }
  const leadingSystems = messages.slice(0, leadingSystemCount)
  const body = messages.slice(leadingSystemCount)

  const units: Record<string, unknown>[][] = []
  for (let i = 0; i < body.length;) {
    const current = body[i]!
    if (current.role === 'assistant' && Array.isArray(current.tool_calls) && current.tool_calls.length > 0) {
      const group: Record<string, unknown>[] = [current]
      i++
      while (i < body.length && body[i]?.role === 'tool') {
        group.push(body[i]!)
        i++
      }
      units.push(group)
    } else {
      units.push([current])
      i++
    }
  }

  const notice: Record<string, unknown> = { role: 'user', content: PRUNED_HISTORY_NOTICE }
  const reserved = Math.min(leadingSystems.length, Math.max(0, maxMessages - 2))
  const keptSystems = leadingSystems.slice(0, reserved)
  const budgetForUnits = Math.max(1, maxMessages - keptSystems.length - 1)

  const keptUnits: Record<string, unknown>[][] = []
  let used = 0
  for (let u = units.length - 1; u >= 0; u--) {
    const unit = units[u]!
    if (used + unit.length <= budgetForUnits) {
      keptUnits.push(unit)
      used += unit.length
    } else {
      break
    }
  }
  keptUnits.reverse()

  if (keptUnits.length === 0 && units.length > 0) {
    // Even the newest atomic unit exceeds budgetForUnits (e.g. massive parallel tool calls);
    // keep a coherent prefix of the latest unit with matching assistant tool_calls + tool results.
    const lastUnit = units[units.length - 1]!
    const head = lastUnit[0]!
    if (head.role === 'assistant' && Array.isArray(head.tool_calls)) {
      const maxTools = Math.max(1, budgetForUnits - 1)
      const keptTools = lastUnit.slice(1, 1 + maxTools)
      const keptIds = new Set(keptTools.map(item => String(item.tool_call_id ?? '')))
      const filteredCalls = (head.tool_calls as Array<Record<string, unknown>>).filter(call => keptIds.has(String(call.id ?? '')))
      if (filteredCalls.length > 0) {
        keptUnits.push([{ ...head, tool_calls: filteredCalls }, ...keptTools])
      } else {
        keptUnits.push([{ role: 'assistant', content: typeof head.content === 'string' && head.content ? head.content : '(tool calls omitted)' }])
      }
    } else {
      keptUnits.push([head])
    }
  }

  const prunedMessages = [...keptSystems, notice, ...keptUnits.flat()]
  return {
    messages: prunedMessages,
    pruned: Math.max(0, messages.length - prunedMessages.length),
  }
}

export function validateChatCompletionsMessages(messages: unknown): void {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ChatCompletionsInputError('Chat Completions messages 不能为空。', 'messages_limit_exceeded')
  }
  if (messages.length > SEP_MAX_CHAT_COMPLETIONS_MESSAGES) {
    throw new ChatCompletionsInputError(
      `Chat Completions messages 数量 (${messages.length}) 超过上限 (${SEP_MAX_CHAT_COMPLETIONS_MESSAGES})。`,
      'messages_limit_exceeded',
    )
  }

  const pendingCalls = new Map<string, number>()
  const assertNoUnansweredCalls = () => {
    for (const index of pendingCalls.values()) {
      throw new ChatCompletionsInputError(
        `Chat Completions messages[${index}] 的 tool_calls 缺少对应的 tool 结果消息。`,
        'tool_call_id_unmatched',
      )
    }
    pendingCalls.clear()
  }

  for (const [index, raw] of messages.entries()) {
    if (!raw || typeof raw !== 'object') {
      throw new ChatCompletionsInputError(`Chat Completions messages[${index}] 格式无效。`, 'tool_call_id_invalid')
    }
    const msg = raw as Record<string, unknown>
    if (msg.role === 'assistant') {
      assertNoUnansweredCalls()
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      for (const call of calls) {
        const id = call && typeof call === 'object' ? (call as Record<string, unknown>).id : undefined
        if (!isValidWireToolCallId(id)) {
          throw new ChatCompletionsInputError(`Chat Completions messages[${index}] 包含无效的 tool_calls[].id。`, 'tool_call_id_invalid')
        }
        if (pendingCalls.has(id)) {
          throw new ChatCompletionsInputError(`Chat Completions messages[${index}] 包含重复的 tool_calls[].id。`, 'tool_call_id_duplicate')
        }
        pendingCalls.set(id, index)
      }
      continue
    }

    if (msg.role === 'tool') {
      const id = msg.tool_call_id
      if (!isValidWireToolCallId(id)) {
        throw new ChatCompletionsInputError(`Chat Completions messages[${index}] 缺少有效的 tool_call_id。`, 'tool_call_id_invalid')
      }
      if (!pendingCalls.delete(id)) {
        throw new ChatCompletionsInputError(
          `Chat Completions messages[${index}] 的 tool_call_id 无法匹配当前轮未消费的 assistant tool_calls。`,
          'tool_call_id_unmatched',
        )
      }
      continue
    }

    assertNoUnansweredCalls()
  }

  assertNoUnansweredCalls()
}

export function summarizeChatCompletionsMessages(messages: unknown): Record<string, unknown> {
  if (!Array.isArray(messages)) return { messagesKind: typeof messages }
  let systemCount = 0
  let userCount = 0
  let assistantCount = 0
  let toolCount = 0
  let missingToolCallIdCount = 0
  const callTraces: string[] = []
  const toolTraces: string[] = []
  const pending = new Set<string>()
  const unmatchedCallTraces: string[] = []
  const orphanToolTraces: string[] = []

  const flushPending = () => {
    for (const id of pending) unmatchedCallTraces.push(callIdTrace(id))
    pending.clear()
  }

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    if (msg.role === 'system') {
      flushPending()
      systemCount++
    } else if (msg.role === 'user') {
      flushPending()
      userCount++
    } else if (msg.role === 'assistant') {
      flushPending()
      assistantCount++
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const id = call && typeof call === 'object' ? (call as Record<string, unknown>).id : undefined
          if (isValidWireToolCallId(id)) {
            pending.add(id)
            callTraces.push(callIdTrace(id))
          } else {
            missingToolCallIdCount++
          }
        }
      }
    } else if (msg.role === 'tool') {
      toolCount++
      const id = msg.tool_call_id
      if (!isValidWireToolCallId(id)) {
        missingToolCallIdCount++
      } else {
        const trace = callIdTrace(id)
        toolTraces.push(trace)
        if (!pending.delete(id)) orphanToolTraces.push(trace)
      }
    }
  }
  flushPending()

  return {
    messageCount: messages.length,
    systemCount,
    userCount,
    assistantCount,
    toolCount,
    toolCalls: callTraces.length,
    toolResults: toolTraces.length,
    missingToolCallIdCount,
    callIdTraces: callTraces.slice(-16),
    toolResultIdTraces: toolTraces.slice(-16),
    unmatchedCallTraces: unmatchedCallTraces.slice(-16),
    orphanToolTraces: orphanToolTraces.slice(-16),
  }
}

/**
 * Normalize a Chat Completions request body into the strict schema accepted by SEP's
 * `POST /api/gateway/v1/chat/completions` (`ChatCompletionRequestSchema.strict()`).
 *
 * Guarantees:
 * - Every `role: "tool"` message has a valid non-empty `tool_call_id` matching an
 *   unconsumed `assistant.tool_calls[].id` from the immediately preceding assistant turn.
 * - Every `assistant.tool_calls[].id` is answered by a paired `role: "tool"` message
 *   before the next non-tool message or the end of `messages`.
 * - Message count never exceeds SEP's 512 limit (leaving room for privacy system prompt).
 */
export function normalizeChatCompletionsPayload(
  payload: unknown,
  options?: { maxMessages?: number; onRepair?: (repair: ChatCompletionsRepairSummary) => void },
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages)) {
    throw new Error('Invalid Chat Completions request')
  }
  const source = payload as Record<string, unknown>
  const normalizedMessages: Record<string, unknown>[] = []
  const pendingCalls = new Set<string>()
  const repair: ChatCompletionsRepairSummary = {
    droppedOrphanTools: 0,
    synthesizedMissingTools: 0,
    droppedInvalidToolCalls: 0,
    prunedMessages: 0,
  }
  let hasToolMessages = false

  const flushPendingCalls = () => {
    if (pendingCalls.size === 0) return
    for (const missingId of pendingCalls) {
      normalizedMessages.push({
        role: 'tool',
        tool_call_id: missingId,
        content: SYNTHETIC_TOOL_RESULT_TEXT,
      })
      repair.synthesizedMissingTools++
      hasToolMessages = true
    }
    pendingCalls.clear()
  }

  for (const raw of source.messages as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    const rawRole = typeof msg.role === 'string' ? msg.role : ''
    const role = rawRole === 'developer' ? 'system' : rawRole
    if (!ALLOWED_ROLES.has(role)) continue

    if (role === 'assistant') {
      flushPendingCalls()
      const seenInTurn = new Set<string>()
      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      const toolCalls: Record<string, unknown>[] = []
      for (const call of rawCalls) {
        if (!call || typeof call !== 'object') {
          repair.droppedInvalidToolCalls++
          continue
        }
        const c = call as Record<string, unknown>
        const fn = c.function && typeof c.function === 'object' ? c.function as Record<string, unknown> : undefined
        const rawId = typeof c.id === 'string' ? c.id.trim() : ''
        if (!isValidWireToolCallId(rawId) || !fn || typeof fn.name !== 'string' || !fn.name.trim()) {
          repair.droppedInvalidToolCalls++
          continue
        }
        if (seenInTurn.has(rawId)) {
          repair.droppedInvalidToolCalls++
          continue
        }
        seenInTurn.add(rawId)
        pendingCalls.add(rawId)
        toolCalls.push({
          id: rawId,
          type: 'function',
          function: {
            name: fn.name.trim(),
            arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          },
        })
      }

      const contentText = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? flattenTextContent(msg.content)
          : null

      if (contentText == null && toolCalls.length === 0) continue

      const out: Record<string, unknown> = { role: 'assistant' }
      if (contentText !== null && (contentText.length > 0 || toolCalls.length === 0)) {
        out.content = contentText
      }
      if (toolCalls.length > 0) {
        out.tool_calls = toolCalls
        hasToolMessages = true
      }
      if (typeof msg.reasoning_content === 'string') {
        out.reasoning_content = msg.reasoning_content
      }
      normalizedMessages.push(out)
      continue
    }

    if (role === 'tool') {
      const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id.trim() : ''
      if (!isValidWireToolCallId(toolCallId) || !pendingCalls.delete(toolCallId)) {
        repair.droppedOrphanTools++
        continue
      }
      hasToolMessages = true
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? flattenTextContent(msg.content)
          : ''
      normalizedMessages.push({
        role: 'tool',
        tool_call_id: toolCallId,
        content: text || SYNTHETIC_TOOL_RESULT_TEXT,
        ...(typeof msg.name === 'string' && msg.name.trim() ? { name: msg.name.trim() } : {}),
      })
      continue
    }

    // system or user
    flushPendingCalls()
    if (role === 'system') {
      const text = typeof msg.content === 'string' ? msg.content : flattenTextContent(msg.content)
      if (!text) continue
      normalizedMessages.push({ role: 'system', content: text })
      continue
    }

    // user
    if (Array.isArray(msg.content)) {
      const parts = sanitizeUserContentParts(msg.content)
      if (parts.length === 0) continue
      normalizedMessages.push({ role: 'user', content: parts })
    } else {
      const text = typeof msg.content === 'string' ? msg.content : ''
      if (!text) continue
      normalizedMessages.push({ role: 'user', content: text })
    }
  }

  flushPendingCalls()

  const maxMessages = Math.min(options?.maxMessages ?? MAX_CHAT_COMPLETIONS_MESSAGES, SEP_MAX_CHAT_COMPLETIONS_MESSAGES)
  const pruned = pruneMessagesWithinLimit(normalizedMessages, maxMessages)
  repair.prunedMessages = pruned.pruned

  if (
    repair.droppedOrphanTools > 0
    || repair.synthesizedMissingTools > 0
    || repair.droppedInvalidToolCalls > 0
    || repair.prunedMessages > 0
  ) {
    options?.onRepair?.(repair)
  }

  validateChatCompletionsMessages(pruned.messages)

  const out: Record<string, unknown> = {
    model: source.model,
    messages: pruned.messages,
    ...(typeof source.stream === 'boolean' ? { stream: source.stream } : {}),
    ...(typeof source.temperature === 'number' ? { temperature: source.temperature } : {}),
  }

  if (source.stream_options && typeof source.stream_options === 'object') {
    const so = source.stream_options as Record<string, unknown>
    if (typeof so.include_usage === 'boolean') {
      out.stream_options = { include_usage: so.include_usage }
    }
  }

  if (Array.isArray(source.tools)) {
    const tools = source.tools
      .map(sanitizeToolDefinition)
      .filter((item): item is Record<string, unknown> => item !== undefined)
    if (tools.length > 0 || hasToolMessages) {
      out.tools = tools
    }
  }

  if (typeof source.tool_choice === 'string' && ['none', 'auto', 'required'].includes(source.tool_choice)) {
    out.tool_choice = source.tool_choice
  } else if (source.tool_choice && typeof source.tool_choice === 'object') {
    const tc = source.tool_choice as Record<string, unknown>
    const fn = tc.function && typeof tc.function === 'object' ? tc.function as Record<string, unknown> : undefined
    if (tc.type === 'function' && fn && typeof fn.name === 'string' && fn.name.trim()) {
      out.tool_choice = { type: 'function', function: { name: fn.name } }
    }
  }

  if (typeof source.parallel_tool_calls === 'boolean') {
    out.parallel_tool_calls = source.parallel_tool_calls
  }

  if (source.thinking && typeof source.thinking === 'object') {
    const t = source.thinking as Record<string, unknown>
    if (t.type === 'enabled' || t.type === 'disabled') {
      out.thinking = { type: t.type }
    }
  }

  if (typeof source.reasoning_effort === 'string' && source.reasoning_effort.trim()) {
    out.reasoning_effort = source.reasoning_effort.trim().slice(0, 64)
  }

  return out
}

type ChatToolSlot = {
  id?: string
  hasName: boolean
  firstChunkInjected: boolean
}

/**
 * Guard Chat Completions SSE streams so upstream chunks with missing, late, or duplicate
 * `choices[].delta.tool_calls[].id` never persist empty or colliding toolCall IDs into Pi sessions.
 * Normal streams with immediate valid IDs pass through with zero buffering.
 */
export class ChatCompletionsCallStream {
  private readonly slots = new Map<number, ChatToolSlot>()
  private readonly usedIds = new Set<string>()
  private readonly deferred: Array<() => string> = []
  private pending = 0
  private bytes = 0

  constructor(
    private readonly limit: number,
    private readonly report?: (observation: ResponsesCallObservation) => void,
  ) {}

  private allocateFallbackId(index: number): string {
    let candidate: string
    do {
      candidate = `csep_tc_${randomUUID().replace(/-/g, '').slice(0, 12)}_${index}`
    } while (this.usedIds.has(candidate))
    this.usedIds.add(candidate)
    return candidate
  }

  private resolveSlot(index: number, rawId: unknown, name: unknown): { slot: ChatToolSlot; rewritten: boolean } {
    let slot = this.slots.get(index)
    const isNew = !slot
    if (!slot) {
      slot = { hasName: false, firstChunkInjected: false }
      this.slots.set(index, slot)
      this.pending++
    }
    if (typeof name === 'string' && name.trim()) slot.hasName = true

    const candidate = typeof rawId === 'string' ? rawId.trim() : ''
    const hasValidCandidate = candidate.length > 0 && isValidWireToolCallId(candidate, MAX_TOOL_CALL_ID_LENGTH)

    if (!slot.id) {
      if (hasValidCandidate) {
        if (this.usedIds.has(candidate)) {
          slot.id = this.allocateFallbackId(index)
          this.pending--
          this.report?.({ stage: 'added', recovered: true, outputIndex: index, callIdState: 'duplicate', callId: slot.id })
          return { slot, rewritten: true }
        }
        slot.id = candidate
        this.usedIds.add(candidate)
        this.pending--
        if (!isNew) {
          this.report?.({ stage: 'done', recovered: true, outputIndex: index, callIdState: 'present', callId: slot.id })
        }
        return { slot, rewritten: candidate !== rawId }
      }
      if (isNew) {
        this.report?.({ stage: 'added', outputIndex: index, callIdState: rawId === undefined ? 'missing' : 'invalid' })
      }
      return { slot, rewritten: false }
    }

    if (hasValidCandidate && candidate !== slot.id) {
      return { slot, rewritten: true }
    }
    return { slot, rewritten: false }
  }

  private finalizePending(): void {
    if (this.pending === 0) return
    for (const [index, slot] of this.slots) {
      if (slot.id) continue
      slot.id = this.allocateFallbackId(index)
      this.report?.({ stage: 'terminal', recovered: true, outputIndex: index, callIdState: 'missing', callId: slot.id })
    }
    this.pending = 0
  }

  accept(chunk: Record<string, unknown>, rawData: string, terminal: boolean): string[] {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : undefined
    const choice = choices?.[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : undefined
    const delta = choice?.delta && typeof choice.delta === 'object' ? choice.delta as Record<string, unknown> : undefined
    const rawToolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : undefined

    let needsRewrite = false
    const touchedIndices: Array<{ pos: number; index: number }> = []
    if (rawToolCalls) {
      for (let pos = 0; pos < rawToolCalls.length; pos++) {
        const entry = rawToolCalls[pos]
        if (!entry || typeof entry !== 'object') continue
        const tc = entry as Record<string, unknown>
        const index = typeof tc.index === 'number' && Number.isSafeInteger(tc.index) && tc.index >= 0 ? tc.index : pos
        const fn = tc.function && typeof tc.function === 'object' ? tc.function as Record<string, unknown> : undefined
        const custom = tc.custom && typeof tc.custom === 'object' ? tc.custom as Record<string, unknown> : undefined
        const name = fn?.name ?? custom?.name
        const { rewritten } = this.resolveSlot(index, tc.id, name)
        touchedIndices.push({ pos, index })
        if (rewritten) needsRewrite = true
      }
    }

    if (terminal) {
      this.finalizePending()
    }

    const encode = (): string => {
      if (!rawToolCalls || touchedIndices.length === 0) return rawData
      let changed = needsRewrite
      const nextToolCalls = rawToolCalls.map((entry, pos) => {
        if (!entry || typeof entry !== 'object') return entry
        const tc = entry as Record<string, unknown>
        const match = touchedIndices.find(item => item.pos === pos)
        if (!match) return entry
        const slot = this.slots.get(match.index)
        if (!slot?.id) return entry
        const needInject = !slot.firstChunkInjected && tc.id !== slot.id
        const needFixConflict = typeof tc.id === 'string' && tc.id.length > 0 && tc.id !== slot.id
        if (needInject || needFixConflict) {
          slot.firstChunkInjected = true
          changed = true
          return { ...tc, index: match.index, id: slot.id }
        }
        if (tc.id === slot.id) slot.firstChunkInjected = true
        return entry
      })
      if (!changed) return rawData
      const nextChoices = choices!.map((entry, i) => (
        i === 0 ? { ...choice!, delta: { ...delta!, tool_calls: nextToolCalls } } : entry
      ))
      return JSON.stringify({ ...chunk, choices: nextChoices })
    }

    if (this.pending > 0) {
      this.bytes += Buffer.byteLength(rawData)
      if (this.bytes > this.limit) {
        throw new ChatCompletionsCallError('等待模型返回 tool_call_id 时超出缓冲上限。', 'missing')
      }
      this.deferred.push(encode)
      return []
    }

    if (this.deferred.length === 0) {
      return [encode()]
    }

    this.bytes = 0
    const frames = this.deferred.splice(0).map(build => build())
    frames.push(encode())
    return frames
  }

  flush(): string[] {
    if (this.deferred.length === 0) return []
    this.finalizePending()
    this.bytes = 0
    return this.deferred.splice(0).map(build => build())
  }
}
