import type { PiMessage } from './pi-coding-agent-adapter'
import { callIdTrace } from './responses-call-id'

const MAX_TOOL_USE_ID_LENGTH = 64
const MAX_WIRE_TOOL_USE_ID_LENGTH = 128
const SAFE_TOOL_USE_ID = /^[A-Za-z0-9_-]{1,64}$/
const SYNTHETIC_TOOL_RESULT_TEXT = '(no tool output)'

export interface MessagesRepairSummary {
  droppedOrphanToolResults: number
  synthesizedMissingToolResults: number
  droppedInvalidToolUses: number
}

export class MessagesInputError extends Error {
  constructor(
    message: string,
    readonly code: 'tool_use_id_invalid' | 'tool_use_id_duplicate' | 'tool_use_id_unmatched',
  ) {
    super(message)
  }
}

function isValidWireToolUseId(value: unknown, maxLength = MAX_WIRE_TOOL_USE_ID_LENGTH): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value === value.trim()
    && !/^(?:undefined|null)$/i.test(value)
    && !value.includes('|')
}

export function claudeGatewayBaseUrl(gatewayUrl: string): string {
  const url = new URL(gatewayUrl)
  const path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/v1') || url.search || url.hash || url.username || url.password) {
    throw new Error('Claude Messages requires a SEP gateway URL ending in /v1.')
  }
  url.pathname = path.slice(0, -3)
  return url.href.replace(/\/$/, '')
}

/**
 * Replay foreign or malformed tool calls with unique, valid IDs on a request copy,
 * keeping valid native Claude history intact while repairing empty/duplicate IDs.
 */
export function prepareMessagesHistory(messages: readonly PiMessage[], model: { id: string; provider: string }): PiMessage[] {
  const usedIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    for (const part of message.content) {
      if (part.type === 'toolCall' && SAFE_TOOL_USE_ID.test(part.id) && !/^(?:undefined|null)$/i.test(part.id)) {
        usedIds.add(part.id)
      }
    }
  }
  let currentTurnQueues = new Map<string, string[]>()
  let nextId = 0
  const allocateId = (): string => {
    let id: string
    do { id = `csep_history_${++nextId}` } while (usedIds.has(id))
    usedIds.add(id)
    return id
  }

  return messages.map(message => {
    if (message.role === 'toolResult') {
      const rawKey = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      const queue = currentTurnQueues.get(rawKey)
      const id = queue?.shift()
      if (queue && queue.length === 0) currentTurnQueues.delete(rawKey)
      return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message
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
    const native = message.api === 'anthropic-messages' && message.provider === model.provider && message.model === model.id
    let mutated = false
    const nextContent: typeof message.content = []

    for (const part of message.content) {
      if (part.type === 'thinking') {
        if (native) nextContent.push(part)
        else mutated = true
        continue
      }
      if (part.type !== 'toolCall') {
        nextContent.push(part)
        continue
      }

      const rawId = typeof part.id === 'string' ? part.id : ''
      let assignedId: string
      if (
        native
        && rawId.length > 0
        && rawId.length <= MAX_TOOL_USE_ID_LENGTH
        && SAFE_TOOL_USE_ID.test(rawId)
        && !/^(?:undefined|null)$/i.test(rawId)
        && !seenInTurn.has(rawId)
      ) {
        assignedId = rawId
      } else {
        // Pi truncates foreign IDs to 64 characters. Their prefixes can collide.
        assignedId = allocateId()
        mutated = true
      }
      seenInTurn.add(assignedId)
      usedIds.add(assignedId)
      const queue = currentTurnQueues.get(rawId)
      if (queue) queue.push(assignedId)
      else currentTurnQueues.set(rawId, [assignedId])
      nextContent.push(assignedId === part.id ? part : { ...part, id: assignedId })
    }

    if (!mutated) return message
    return { ...message, content: nextContent }
  })
}

export function validateMessagesPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages)) {
    throw new MessagesInputError('Claude Messages 请求缺少有效的 messages 数组。', 'tool_use_id_invalid')
  }
  const pendingUses = new Map<string, number>()
  const assertNoUnanswered = () => {
    for (const index of pendingUses.values()) {
      throw new MessagesInputError(
        `Claude Messages messages[${index}] 的 tool_use 缺少对应的 tool_result。`,
        'tool_use_id_unmatched',
      )
    }
    pendingUses.clear()
  }

  for (const [index, raw] of (payload.messages as unknown[]).entries()) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    const blocks = Array.isArray(msg.content) ? msg.content : []

    if (msg.role === 'assistant') {
      assertNoUnanswered()
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const part = block as Record<string, unknown>
        if (part.type !== 'tool_use') continue
        if (!isValidWireToolUseId(part.id)) {
          throw new MessagesInputError(`Claude Messages messages[${index}] 包含无效的 tool_use.id。`, 'tool_use_id_invalid')
        }
        if (pendingUses.has(part.id)) {
          throw new MessagesInputError(`Claude Messages messages[${index}] 包含重复的 tool_use.id。`, 'tool_use_id_duplicate')
        }
        pendingUses.set(part.id, index)
      }
      continue
    }

    if (msg.role === 'user') {
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const part = block as Record<string, unknown>
        if (part.type !== 'tool_result') continue
        if (!isValidWireToolUseId(part.tool_use_id)) {
          throw new MessagesInputError(`Claude Messages messages[${index}] 缺少有效的 tool_use_id。`, 'tool_use_id_invalid')
        }
        if (!pendingUses.delete(part.tool_use_id)) {
          throw new MessagesInputError(
            `Claude Messages messages[${index}] 的 tool_result 无法匹配上一轮 assistant tool_use。`,
            'tool_use_id_unmatched',
          )
        }
      }
      assertNoUnanswered()
      continue
    }

    assertNoUnanswered()
  }

  assertNoUnanswered()
}

export function summarizeMessagesPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages)) {
    return { messagesKind: typeof payload }
  }
  const messages = payload.messages as unknown[]
  let userCount = 0
  let assistantCount = 0
  let missingIdCount = 0
  const useTraces: string[] = []
  const resultTraces: string[] = []
  const pending = new Set<string>()
  const unmatchedUseTraces: string[] = []
  const orphanResultTraces: string[] = []

  const flushPending = () => {
    for (const id of pending) unmatchedUseTraces.push(callIdTrace(id))
    pending.clear()
  }

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    const blocks = Array.isArray(msg.content) ? msg.content : []
    if (msg.role === 'assistant') {
      flushPending()
      assistantCount++
      for (const block of blocks) {
        const part = block && typeof block === 'object' ? block as Record<string, unknown> : undefined
        if (part?.type !== 'tool_use') continue
        if (isValidWireToolUseId(part.id)) {
          pending.add(part.id)
          useTraces.push(callIdTrace(part.id))
        } else missingIdCount++
      }
    } else if (msg.role === 'user') {
      userCount++
      for (const block of blocks) {
        const part = block && typeof block === 'object' ? block as Record<string, unknown> : undefined
        if (part?.type !== 'tool_result') continue
        if (!isValidWireToolUseId(part.tool_use_id)) {
          missingIdCount++
        } else {
          const trace = callIdTrace(part.tool_use_id)
          resultTraces.push(trace)
          if (!pending.delete(part.tool_use_id)) orphanResultTraces.push(trace)
        }
      }
      flushPending()
    }
  }
  flushPending()

  return {
    messageCount: messages.length,
    userCount,
    assistantCount,
    toolUses: useTraces.length,
    toolResults: resultTraces.length,
    missingIdCount,
    toolUseIdTraces: useTraces.slice(-16),
    toolResultIdTraces: resultTraces.slice(-16),
    unmatchedUseTraces: unmatchedUseTraces.slice(-16),
    orphanResultTraces: orphanResultTraces.slice(-16),
  }
}

/**
 * Repair tool_use / tool_result pairing on a Claude Messages request copy without
 * stripping native Anthropic fields (thinking, cache_control, images, max_tokens).
 */
export function normalizeMessagesPayload(
  payload: unknown,
  options?: { onRepair?: (repair: MessagesRepairSummary) => void },
): unknown {
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages)) {
    return payload
  }
  const source = payload as Record<string, unknown>
  const normalizedMessages: Record<string, unknown>[] = []
  const pendingUses = new Set<string>()
  const repair: MessagesRepairSummary = {
    droppedOrphanToolResults: 0,
    synthesizedMissingToolResults: 0,
    droppedInvalidToolUses: 0,
  }

  const syntheticBlocksFor = (ids: readonly string[]): Record<string, unknown>[] => ids.map(id => {
    repair.synthesizedMissingToolResults++
    return {
      type: 'tool_result',
      tool_use_id: id,
      content: SYNTHETIC_TOOL_RESULT_TEXT,
      is_error: true,
    }
  })

  const flushPendingAsNewUserMessage = () => {
    if (pendingUses.size === 0) return
    const missing = [...pendingUses]
    pendingUses.clear()
    normalizedMessages.push({
      role: 'user',
      content: syntheticBlocksFor(missing),
    })
  }

  for (const raw of source.messages as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>

    if (msg.role === 'assistant') {
      flushPendingAsNewUserMessage()
      if (!Array.isArray(msg.content)) {
        normalizedMessages.push(msg)
        continue
      }
      const seenInTurn = new Set<string>()
      const nextContent: unknown[] = []
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') {
          nextContent.push(block)
          continue
        }
        const part = block as Record<string, unknown>
        if (part.type !== 'tool_use') {
          nextContent.push(block)
          continue
        }
        const rawId = typeof part.id === 'string' ? part.id.trim() : ''
        if (!isValidWireToolUseId(rawId) || seenInTurn.has(rawId)) {
          repair.droppedInvalidToolUses++
          continue
        }
        seenInTurn.add(rawId)
        pendingUses.add(rawId)
        nextContent.push(rawId === part.id ? part : { ...part, id: rawId })
      }
      if (nextContent.length === 0) continue
      normalizedMessages.push({ ...msg, content: nextContent })
      continue
    }

    if (msg.role === 'user') {
      if (Array.isArray(msg.content)) {
        const keptToolResults: unknown[] = []
        const otherBlocks: unknown[] = []
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') {
            otherBlocks.push(block)
            continue
          }
          const part = block as Record<string, unknown>
          if (part.type !== 'tool_result') {
            otherBlocks.push(block)
            continue
          }
          const rawId = typeof part.tool_use_id === 'string' ? part.tool_use_id.trim() : ''
          if (!isValidWireToolUseId(rawId) || !pendingUses.delete(rawId)) {
            repair.droppedOrphanToolResults++
            continue
          }
          keptToolResults.push(rawId === part.tool_use_id ? part : { ...part, tool_use_id: rawId })
        }
        const missing = [...pendingUses]
        pendingUses.clear()
        const synthetic = missing.length > 0 ? syntheticBlocksFor(missing) : []
        const nextContent = [...keptToolResults, ...synthetic, ...otherBlocks]
        if (nextContent.length === 0) continue
        normalizedMessages.push({ ...msg, content: nextContent })
        continue
      }

      if (pendingUses.size > 0) {
        const missing = [...pendingUses]
        pendingUses.clear()
        const text = typeof msg.content === 'string' ? msg.content : ''
        const nextContent: unknown[] = [...syntheticBlocksFor(missing)]
        if (text) nextContent.push({ type: 'text', text })
        normalizedMessages.push({ ...msg, content: nextContent })
        continue
      }

      normalizedMessages.push(msg)
      continue
    }

    flushPendingAsNewUserMessage()
    normalizedMessages.push(msg)
  }

  flushPendingAsNewUserMessage()

  if (
    repair.droppedOrphanToolResults > 0
    || repair.synthesizedMissingToolResults > 0
    || repair.droppedInvalidToolUses > 0
  ) {
    options?.onRepair?.(repair)
  }

  const next = { ...source, messages: normalizedMessages }
  validateMessagesPayload(next)
  return next
}
