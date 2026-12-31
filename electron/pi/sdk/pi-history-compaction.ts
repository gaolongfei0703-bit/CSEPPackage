import { createHash } from 'node:crypto'
import type { GatewayProtocol } from '../../common/gateway-protocol-config'
import type { RuntimeFailureCode } from '../../../src/shared/runtime-feedback'
import type { PiMessage } from './pi-coding-agent-adapter'

export const DEFAULT_TOOL_HISTORY_SOFT_BUDGET_TOKENS = 96_000
export const DEFAULT_TOOL_HISTORY_HARD_BUDGET_TOKENS = 480_000
export const DEFAULT_KEEP_RECENT_TOOL_TURNS = 4
export const DEFAULT_FOLDED_TOOL_RESULT_MAX_CHARS = 1_600
export const DEFAULT_EMERGENCY_LATEST_TOOL_RESULT_MAX_CHARS = 24_000
export const DEFAULT_EMERGENCY_RECENT_TOOL_RESULT_MAX_CHARS = 3_000
export const DEFAULT_EMERGENCY_USER_MESSAGE_MAX_CHARS = 16_000
export const MAX_COMPACTION_HISTORY_CHARS = 180_000
export const MAX_COMPACTION_PREFIX_CHARS = 80_000
export const MAX_PREVIOUS_SUMMARY_CHARS = 32_000
const MAX_REJECTED_REQUEST_FINGERPRINTS = 16

const ESTIMATED_IMAGE_TOKENS = 1_600
const MAX_COMPACTION_USER_CHARS = 8_000
const MAX_COMPACTION_ASSISTANT_TEXT_CHARS = 6_000
const MAX_COMPACTION_THINKING_CHARS = 2_000
const MAX_COMPACTION_TOOL_ARG_VALUE_CHARS = 400
const MAX_COMPACTION_TOOL_ARGS_TOTAL_CHARS = 1_200
const SYNTHETIC_MISSING_TOOL_RESULT = '(tool result unavailable)'
const OMITTED_TOOL_IMAGE_MARKER = '[较早的工具返回图片已省略以节省上下文]'

const CIRCUIT_BREAKABLE_FAILURE_CODES: ReadonlySet<RuntimeFailureCode> = new Set([
  'MODEL_INVALID_REQUEST',
  'MODEL_UNSUPPORTED_PARAMETER',
  'MODEL_TOOL_SCHEMA_INCOMPATIBLE',
  'MODEL_OUTPUT_SCHEMA_INVALID',
  'MODEL_REQUEST_TOO_LARGE',
  'MODEL_SESSION_CONTEXT_EXPIRED',
  'MODEL_CONTEXT_EXCEEDED',
])

export interface SessionMessageRepairSummary {
  repairedToolCallIds: number
  droppedOrphanToolResults: number
  synthesizedMissingToolResults: number
  skippedErroredAssistants: number
}

export interface ToolHistoryCompactionOptions {
  softBudgetTokens?: number
  hardBudgetTokens?: number
  keepRecentToolTurns?: number
  foldedToolResultMaxChars?: number
  emergencyLatestToolResultMaxChars?: number
  emergencyRecentToolResultMaxChars?: number
  emergencyUserMessageMaxChars?: number
  overheadTokens?: number
}

export interface ToolHistoryCompactionResult {
  messages: PiMessage[]
  estimatedTokensBefore: number
  estimatedTokensAfter: number
  compactedToolResults: number
  omittedImages: number
  truncatedAssistants: number
  truncatedToolArgs: number
  truncatedUsers: number
}

export interface CompactionSafeguardSummary {
  adjustedCutPoint: boolean
  boundedHistoryMessages: boolean
  boundedTurnPrefixMessages: boolean
  boundedPreviousSummary: boolean
}

function isUsableRawToolCallId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0 || /^(?:undefined|null)$/i.test(trimmed)) return false
  const pipeIndex = trimmed.indexOf('|')
  if (pipeIndex === 0) return false
  if (pipeIndex > 0) {
    const prefix = trimmed.slice(0, pipeIndex).trim()
    if (prefix.length === 0 || /^(?:undefined|null)$/i.test(prefix)) return false
  }
  return true
}

/**
 * CJK-aware conservative token estimate for outbound message arrays.
 * ASCII counts ~0.25 token/char; non-ASCII counts ~0.8 token/char so Chinese-heavy
 * tool logs never silently blow past a 1M context window under chars/4 estimates.
 */
export function estimateTextTokens(text: string): number {
  let tenths = 0
  for (let i = 0; i < text.length; i++) {
    tenths += text.charCodeAt(i) <= 0x7f ? 2.5 : 8
  }
  return Math.ceil(tenths / 10)
}

export function estimateMessageTokens(message: PiMessage): number {
  if (message.role === 'user') {
    if (typeof message.content === 'string') return estimateTextTokens(message.content)
    let tokens = 0
    for (const part of message.content) {
      if (part.type === 'text') tokens += estimateTextTokens(part.text)
      else if (part.type === 'image') tokens += ESTIMATED_IMAGE_TOKENS
    }
    return tokens
  }
  if (message.role === 'assistant') {
    let tokens = 0
    for (const part of message.content) {
      if (part.type === 'text') tokens += estimateTextTokens(part.text)
      else if (part.type === 'thinking') tokens += estimateTextTokens(part.thinking)
      else if (part.type === 'toolCall') {
        tokens += estimateTextTokens(part.name) + estimateTextTokens(JSON.stringify(part.arguments ?? {}))
      }
    }
    return tokens
  }
  if (message.role === 'toolResult') {
    let tokens = 0
    for (const part of message.content) {
      if (part.type === 'text') tokens += estimateTextTokens(part.text)
      else if (part.type === 'image') tokens += ESTIMATED_IMAGE_TOKENS
    }
    return tokens
  }
  return 0
}

export function estimateHistoryTokens(messages: readonly PiMessage[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}

function truncateHeadTail(text: string, maxChars: number, marker: (originalLength: number) => string): string {
  if (text.length <= maxChars) return text
  const note = marker(text.length)
  const available = Math.max(80, maxChars - note.length)
  const head = Math.ceil(available * 0.65)
  const tail = Math.max(0, available - head)
  if (tail === 0) return `${text.slice(0, head)}${note}`
  return `${text.slice(0, head)}${note}${text.slice(text.length - tail)}`
}

/**
 * Repair broken session histories on the outbound request copy without mutating persisted entries:
 * - Drops errored/aborted assistant turns (matching Pi's transformMessages) so any stale toolResults
 *   following them cannot become orphaned on the wire.
 * - Assigns unique IDs to empty, missing, or duplicate toolCall IDs and pairs their following
 *   toolResults in FIFO order.
 * - Drops orphaned toolResults with no matching pending toolCall.
 * - Synthesizes missing toolResults when an assistant toolCall batch was left incomplete.
 */
export function sanitizeSessionMessages(messages: readonly PiMessage[]): {
  messages: PiMessage[]
  repaired: SessionMessageRepairSummary
} {
  const repaired: SessionMessageRepairSummary = {
    repairedToolCallIds: 0,
    droppedOrphanToolResults: 0,
    synthesizedMissingToolResults: 0,
    skippedErroredAssistants: 0,
  }

  const usedIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    for (const part of message.content) {
      if (part.type === 'toolCall' && isUsableRawToolCallId(part.id)) {
        usedIds.add(part.id.trim())
      }
    }
  }

  let nextSynthetic = 0
  const allocateId = (): string => {
    let candidate: string
    do { candidate = `csep_hist_${++nextSynthetic}` } while (usedIds.has(candidate))
    usedIds.add(candidate)
    return candidate
  }

  const result: PiMessage[] = []
  let turnQueues = new Map<string, string[]>()
  const pendingCalls = new Map<string, { name: string; timestamp: number }>()

  const flushPendingCalls = () => {
    if (pendingCalls.size === 0) return
    for (const [toolCallId, info] of pendingCalls) {
      result.push({
        role: 'toolResult',
        toolCallId,
        toolName: info.name,
        content: [{ type: 'text', text: SYNTHETIC_MISSING_TOOL_RESULT }],
        isError: true,
        timestamp: info.timestamp,
      })
      repaired.synthesizedMissingToolResults++
    }
    pendingCalls.clear()
    turnQueues = new Map()
  }

  let mutated = false
  for (const message of messages) {
    if (message.role === 'assistant') {
      flushPendingCalls()
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        repaired.skippedErroredAssistants++
        mutated = true
        continue
      }

      const seenInTurn = new Set<string>()
      turnQueues = new Map()
      let contentMutated = false
      const nextContent = message.content.map(part => {
        if (part.type !== 'toolCall') return part
        const rawKey = typeof part.id === 'string' ? part.id : ''
        const trimmed = rawKey.trim()
        let assignedId: string
        if (isUsableRawToolCallId(rawKey) && !seenInTurn.has(trimmed)) {
          assignedId = trimmed
        } else {
          assignedId = allocateId()
          repaired.repairedToolCallIds++
        }
        seenInTurn.add(assignedId)
        usedIds.add(assignedId)
        const queue = turnQueues.get(rawKey)
        if (queue) queue.push(assignedId)
        else turnQueues.set(rawKey, [assignedId])
        pendingCalls.set(assignedId, { name: part.name, timestamp: message.timestamp })
        if (assignedId !== part.id) {
          contentMutated = true
          mutated = true
          return { ...part, id: assignedId }
        }
        return part
      })

      result.push(contentMutated ? { ...message, content: nextContent } : message)
      continue
    }

    if (message.role === 'toolResult') {
      const rawKey = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      const queue = turnQueues.get(rawKey)
      let assignedId = queue?.shift()
      if (queue && queue.length === 0) turnQueues.delete(rawKey)
      if (!assignedId && rawKey.trim() && rawKey.trim() !== rawKey) {
        const trimmedQueue = turnQueues.get(rawKey.trim())
        assignedId = trimmedQueue?.shift()
        if (trimmedQueue && trimmedQueue.length === 0) turnQueues.delete(rawKey.trim())
      }
      if (!assignedId || !pendingCalls.delete(assignedId)) {
        repaired.droppedOrphanToolResults++
        mutated = true
        continue
      }
      if (assignedId !== message.toolCallId) {
        mutated = true
        result.push({ ...message, toolCallId: assignedId })
      } else {
        result.push(message)
      }
      continue
    }

    flushPendingCalls()
    result.push(message)
  }

  flushPendingCalls()

  if (!mutated && repaired.synthesizedMissingToolResults === 0) {
    return { messages: [...messages], repaired }
  }
  return { messages: result, repaired }
}

function foldToolResultMessage(
  message: Extract<PiMessage, { role: 'toolResult' }>,
  maxChars: number,
  dropImages: boolean,
): { message: Extract<PiMessage, { role: 'toolResult' }>; compacted: boolean; omittedImages: number } {
  let compacted = false
  let omittedImages = 0
  const nextContent = message.content.map(part => {
    if (part.type === 'image') {
      if (!dropImages) return part
      compacted = true
      omittedImages++
      return { type: 'text' as const, text: OMITTED_TOOL_IMAGE_MARKER }
    }
    if (part.type === 'text' && part.text.length > maxChars) {
      compacted = true
      return {
        ...part,
        text: truncateHeadTail(
          part.text,
          maxChars,
          len => `\n\n[较早工具输出已折叠：原长 ${len} 字符，已保留首尾摘要；如需完整内容请重新读取]\n\n`,
        ),
      }
    }
    return part
  })
  return {
    message: compacted ? { ...message, content: nextContent } : message,
    compacted,
    omittedImages,
  }
}

/**
 * Request-copy-only tool history compaction for long multi-turn tool loops.
 * Never removes toolCall/toolResult messages and never alters toolCallIds.
 */
export function compactToolResultHistory(
  messages: readonly PiMessage[],
  options: ToolHistoryCompactionOptions = {},
): ToolHistoryCompactionResult {
  const softBudgetTokens = options.softBudgetTokens ?? DEFAULT_TOOL_HISTORY_SOFT_BUDGET_TOKENS
  const hardBudgetTokens = options.hardBudgetTokens ?? DEFAULT_TOOL_HISTORY_HARD_BUDGET_TOKENS
  const keepRecentToolTurns = Math.max(1, options.keepRecentToolTurns ?? DEFAULT_KEEP_RECENT_TOOL_TURNS)
  const foldedMaxChars = options.foldedToolResultMaxChars ?? DEFAULT_FOLDED_TOOL_RESULT_MAX_CHARS
  const emergencyLatestMaxChars = options.emergencyLatestToolResultMaxChars ?? DEFAULT_EMERGENCY_LATEST_TOOL_RESULT_MAX_CHARS
  const emergencyRecentMaxChars = options.emergencyRecentToolResultMaxChars ?? DEFAULT_EMERGENCY_RECENT_TOOL_RESULT_MAX_CHARS
  const emergencyUserMaxChars = options.emergencyUserMessageMaxChars ?? DEFAULT_EMERGENCY_USER_MESSAGE_MAX_CHARS
  const overheadTokens = Math.max(0, options.overheadTokens ?? 0)

  const estimatedTokensBefore = estimateHistoryTokens(messages) + overheadTokens
  if (estimatedTokensBefore <= softBudgetTokens) {
    return {
      messages: [...messages],
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      compactedToolResults: 0,
      omittedImages: 0,
      truncatedAssistants: 0,
      truncatedToolArgs: 0,
      truncatedUsers: 0,
    }
  }

  // Assign each toolResult to its owning tool-call turn index (counting assistant messages that precede toolResults).
  const turnIndices: number[] = []
  let currentTurn = -1
  let sawToolResultSinceAssistant = false
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === 'toolResult') {
      if (!sawToolResultSinceAssistant) {
        currentTurn++
        sawToolResultSinceAssistant = true
      }
      turnIndices.push(currentTurn)
    } else {
      sawToolResultSinceAssistant = false
      turnIndices.push(-1)
    }
  }
  const totalToolTurns = currentTurn + 1
  const protectedFromTurn = Math.max(0, totalToolTurns - keepRecentToolTurns)
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { lastUserIndex = i; break }
  }

  let compactedToolResults = 0
  let omittedImages = 0
  let truncatedAssistants = 0
  let truncatedToolArgs = 0
  let truncatedUsers = 0
  let working = messages.map((message, index) => {
    if (message.role !== 'toolResult') return message
    if (turnIndices[index]! >= protectedFromTurn) return message
    const folded = foldToolResultMessage(message, foldedMaxChars, true)
    if (folded.compacted) compactedToolResults++
    omittedImages += folded.omittedImages
    return folded.message
  })

  let estimatedTokensAfter = estimateHistoryTokens(working) + overheadTokens
  if (estimatedTokensAfter > hardBudgetTokens) {
    // Emergency brake: cap recent tool results, oversized earlier assistant text/thinking/toolArgs,
    // and oversized earlier user inputs while strictly preserving every toolCall / toolResult pair and toolCallId.
    const latestTurn = totalToolTurns - 1
    working = working.map((message, index) => {
      if (message.role === 'toolResult') {
        const turn = turnIndices[index]!
        const limit = turn === latestTurn ? emergencyLatestMaxChars : emergencyRecentMaxChars
        const folded = foldToolResultMessage(message, limit, turn !== latestTurn)
        if (folded.compacted) compactedToolResults++
        omittedImages += folded.omittedImages
        return folded.message
      }
      if (message.role === 'user' && index !== lastUserIndex) {
        if (typeof message.content === 'string' && message.content.length > emergencyUserMaxChars) {
          truncatedUsers++
          return {
            ...message,
            content: truncateHeadTail(message.content, emergencyUserMaxChars, len => `\n\n[较早用户输入已折叠：原长 ${len} 字符]\n\n`),
          }
        }
        if (Array.isArray(message.content)) {
          let changed = false
          const nextContent = message.content.map(part => {
            if (part.type === 'text' && part.text.length > emergencyUserMaxChars) {
              changed = true
              return {
                ...part,
                text: truncateHeadTail(part.text, emergencyUserMaxChars, len => `\n\n[较早用户输入已折叠：原长 ${len} 字符]\n\n`),
              }
            }
            return part
          })
          if (changed) {
            truncatedUsers++
            return { ...message, content: nextContent }
          }
        }
        return message
      }
      if (message.role === 'assistant' && index < working.length - 2) {
        let changed = false
        let argsChanged = false
        const nextContent = message.content.map(part => {
          if (part.type === 'text' && part.text.length > 4_000) {
            changed = true
            return {
              ...part,
              text: truncateHeadTail(part.text, 4_000, len => `\n\n[较早助手回复已折叠：原长 ${len} 字符]\n\n`),
            }
          }
          if (part.type === 'thinking' && part.thinking.length > 2_000) {
            changed = true
            return {
              ...part,
              thinking: truncateHeadTail(part.thinking, 2_000, len => `\n\n[较早思考已折叠：原长 ${len} 字符]\n\n`),
            }
          }
          if (part.type === 'toolCall' && part.arguments && typeof part.arguments === 'object' && !Array.isArray(part.arguments)) {
            const trimmed = truncateToolArgsForCompaction(part.arguments as Record<string, unknown>)
            if (trimmed.changed) {
              changed = true
              argsChanged = true
              return { ...part, arguments: trimmed.args }
            }
          }
          return part
        })
        if (changed) {
          truncatedAssistants++
          if (argsChanged) truncatedToolArgs++
          return { ...message, content: nextContent }
        }
      }
      return message
    })
    estimatedTokensAfter = estimateHistoryTokens(working) + overheadTokens
  }

  return {
    messages: working,
    estimatedTokensBefore,
    estimatedTokensAfter,
    compactedToolResults,
    omittedImages,
    truncatedAssistants,
    truncatedToolArgs,
    truncatedUsers,
  }
}

function truncateToolArgsForCompaction(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean } {
  let serialized = ''
  try { serialized = JSON.stringify(args) } catch { return { args: { _truncated: true }, changed: true } }
  if (serialized.length <= MAX_COMPACTION_TOOL_ARGS_TOTAL_CHARS) return { args, changed: false }

  const compacted: Record<string, unknown> = {}
  let budget = MAX_COMPACTION_TOOL_ARGS_TOTAL_CHARS
  for (const [key, value] of Object.entries(args)) {
    if (budget <= 0) {
      compacted._omittedFields = true
      break
    }
    if (typeof value === 'string') {
      const cap = Math.min(MAX_COMPACTION_TOOL_ARG_VALUE_CHARS, Math.max(64, budget))
      const text = value.length > cap ? `${value.slice(0, cap)}...[+${value.length - cap} chars]` : value
      compacted[key] = text
      budget -= key.length + text.length
    } else {
      let json = ''
      try { json = JSON.stringify(value) ?? 'null' } catch { json = '[unserializable]' }
      if (json.length > MAX_COMPACTION_TOOL_ARG_VALUE_CHARS) {
        const cap = Math.min(MAX_COMPACTION_TOOL_ARG_VALUE_CHARS, Math.max(64, budget))
        compacted[key] = `${json.slice(0, cap)}...[+${json.length - cap} chars]`
        budget -= key.length + cap
      } else {
        compacted[key] = value
        budget -= key.length + json.length
      }
    }
  }
  return { args: compacted, changed: true }
}

function estimateSerializedCompactionChars(message: unknown): number {
  if (!message || typeof message !== 'object') return 0
  const msg = message as Record<string, unknown>
  if (msg.role === 'user' || msg.role === 'custom') {
    const content = msg.content
    if (typeof content === 'string') return content.length + 16
    if (Array.isArray(content)) {
      return content.reduce<number>((sum, part) => sum + (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text.length : 16), 16)
    }
    return 16
  }
  if (msg.role === 'assistant' && Array.isArray(msg.content)) {
    let total = 24
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue
      const block = part as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') total += block.text.length + 16
      else if (block.type === 'thinking' && typeof block.thinking === 'string') total += block.thinking.length + 24
      else if (block.type === 'toolCall') {
        total += (typeof block.name === 'string' ? block.name.length : 8) + 16
        try { total += JSON.stringify(block.arguments ?? {}).length } catch { total += 32 }
      }
    }
    return total
  }
  if (msg.role === 'toolResult') {
    // Pi's serializeConversation caps each toolResult to 2,000 chars.
    const content = msg.content
    let raw = 0
    if (typeof content === 'string') raw = content.length
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          raw += (part as { text: string }).text.length
        }
      }
    }
    return Math.min(raw, 2_060) + 24
  }
  if (msg.role === 'bashExecution') {
    const cmd = typeof msg.command === 'string' ? msg.command.length : 0
    const out = typeof msg.output === 'string' ? msg.output.length : 0
    return cmd + out + 32
  }
  if ((msg.role === 'branchSummary' || msg.role === 'compactionSummary') && typeof msg.summary === 'string') {
    return msg.summary.length + 32
  }
  return 32
}

function capIndividualCompactionMessage<T>(message: T): { message: T; changed: boolean } {
  if (!message || typeof message !== 'object') return { message, changed: false }
  const msg = message as Record<string, unknown>

  if (msg.role === 'user' || msg.role === 'custom') {
    if (typeof msg.content === 'string' && msg.content.length > MAX_COMPACTION_USER_CHARS) {
      return {
        message: {
          ...msg,
          content: truncateHeadTail(msg.content, MAX_COMPACTION_USER_CHARS, len => `\n...[用户内容已截断，原长 ${len} 字符]...\n`),
        } as T,
        changed: true,
      }
    }
    if (Array.isArray(msg.content)) {
      let changed = false
      let remaining = MAX_COMPACTION_USER_CHARS
      const nextContent = msg.content.map(part => {
        if (!part || typeof part !== 'object') return part
        const block = part as Record<string, unknown>
        if (block.type === 'text' && typeof block.text === 'string') {
          if (block.text.length > remaining) {
            changed = true
            const cap = Math.max(200, remaining)
            remaining = 0
            return {
              ...block,
              text: truncateHeadTail(block.text, cap, len => `\n...[用户内容已截断，原长 ${len} 字符]...\n`),
            }
          }
          remaining = Math.max(0, remaining - block.text.length)
        }
        return part
      })
      return { message: changed ? { ...msg, content: nextContent } as T : message, changed }
    }
    return { message, changed: false }
  }

  if (msg.role === 'assistant' && Array.isArray(msg.content)) {
    let changed = false
    const nextContent = msg.content.map(part => {
      if (!part || typeof part !== 'object') return part
      const block = part as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > MAX_COMPACTION_ASSISTANT_TEXT_CHARS) {
        changed = true
        return {
          ...block,
          text: truncateHeadTail(block.text, MAX_COMPACTION_ASSISTANT_TEXT_CHARS, len => `\n...[助手回复已截断，原长 ${len} 字符]...\n`),
        }
      }
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > MAX_COMPACTION_THINKING_CHARS) {
        changed = true
        return {
          ...block,
          thinking: truncateHeadTail(block.thinking, MAX_COMPACTION_THINKING_CHARS, len => `\n...[思考过程已截断，原长 ${len} 字符]...\n`),
        }
      }
      if (block.type === 'toolCall' && block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)) {
        const trimmed = truncateToolArgsForCompaction(block.arguments as Record<string, unknown>)
        if (trimmed.changed) {
          changed = true
          return { ...block, arguments: trimmed.args }
        }
      }
      return part
    })
    return { message: changed ? { ...msg, content: nextContent } as T : message, changed }
  }

  if (msg.role === 'bashExecution' && typeof msg.output === 'string' && msg.output.length > 4_000) {
    return {
      message: {
        ...msg,
        output: truncateHeadTail(msg.output, 4_000, len => `\n...[命令输出已截断，原长 ${len} 字符]...\n`),
      } as T,
      changed: true,
    }
  }

  return { message, changed: false }
}

/**
 * Bound a message list sent to Pi's summarization prompt so overflow compaction itself
 * can never exceed the model's context window (e.g. 1,048,576 tokens).
 */
export function boundMessagesForCompaction<T>(
  messages: readonly T[],
  maxChars: number,
): { messages: T[]; changed: boolean } {
  let totalBefore = 0
  for (const message of messages) totalBefore += estimateSerializedCompactionChars(message)
  if (totalBefore <= maxChars) return { messages: [...messages], changed: false }

  let changed = false
  const capped = messages.map(item => {
    const res = capIndividualCompactionMessage(item)
    if (res.changed) changed = true
    return res.message
  })

  const sizes = capped.map(estimateSerializedCompactionChars)
  const totalAfterCap = sizes.reduce((sum, n) => sum + n, 0)
  if (totalAfterCap <= maxChars) {
    return { messages: capped, changed }
  }

  // Keep head (original goal & early context) + tail (most recent progress), omitting middle messages.
  const headBudget = Math.floor(maxChars * 0.25)
  const tailBudget = Math.max(4_000, maxChars - headBudget - 256)
  const head: T[] = []
  let headUsed = 0
  let headEnd = 0
  while (headEnd < capped.length && headUsed + sizes[headEnd]! <= headBudget) {
    head.push(capped[headEnd]!)
    headUsed += sizes[headEnd]!
    headEnd++
  }

  const tail: T[] = []
  let tailUsed = 0
  let tailStart = capped.length
  while (tailStart > headEnd && tailUsed + sizes[tailStart - 1]! <= tailBudget) {
    tailStart--
    tail.push(capped[tailStart]!)
    tailUsed += sizes[tailStart]!
  }
  tail.reverse()

  if (head.length === 0 && tail.length === 0 && capped.length > 0) {
    tail.push(capped[capped.length - 1]!)
    tailStart = capped.length - 1
  }

  const omitted = Math.max(0, tailStart - headEnd)
  if (omitted === 0) return { messages: [...head, ...tail], changed: true }

  const marker = {
    role: 'user',
    content: [{ type: 'text', text: `[历史摘要裁剪：中间省略 ${omitted} 条较早消息以避免压缩请求超过模型上下文上限]` }],
    timestamp: Date.now(),
  } as unknown as T

  return {
    messages: [...head, marker, ...tail],
    changed: true,
  }
}

export interface CompactionPreparationLike<TMessage = unknown> {
  firstKeptEntryId: string
  messagesToSummarize: TMessage[]
  turnPrefixMessages: TMessage[]
  isSplitTurn: boolean
  previousSummary?: string
}

export interface CompactionBranchEntryLike {
  id?: string
  type: string
  message?: unknown
}

export interface CompactionEventLike<TMessage = unknown> {
  preparation: CompactionPreparationLike<TMessage>
  branchEntries: readonly CompactionBranchEntryLike[]
}

function getCompactionMessageMeta(entry: CompactionBranchEntryLike | undefined): { role?: string; stopReason?: string } | undefined {
  if (!entry || entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') return undefined
  const record = entry.message as Record<string, unknown>
  return {
    role: typeof record.role === 'string' ? record.role : undefined,
    stopReason: typeof record.stopReason === 'string' ? record.stopReason : undefined,
  }
}

/**
 * Harden Pi's `session_before_compact` preparation:
 * 1. Never keep a cut point whose retained suffix begins with an orphaned `toolResult`.
 * 2. Strictly bound `messagesToSummarize`, `turnPrefixMessages`, and `previousSummary`
 *    so compaction summarization cannot fail with another context-overflow 400.
 */
export function safeguardCompactionPreparation<TMessage>(
  event: CompactionEventLike<TMessage>,
  limits: { maxHistoryChars?: number; maxPrefixChars?: number; maxPreviousSummaryChars?: number } = {},
): CompactionSafeguardSummary {
  const { preparation, branchEntries } = event
  let adjustedCutPoint = false

  const firstKeptIndex = branchEntries.findIndex(entry => entry.id === preparation.firstKeptEntryId)
  if (firstKeptIndex >= 0) {
    const keptMeta = getCompactionMessageMeta(branchEntries[firstKeptIndex])
    const startsWithOrphanTool = keptMeta?.role === 'toolResult'
    const isNonTerminalErroredAssistant = keptMeta?.role === 'assistant'
      && (keptMeta.stopReason === 'error' || keptMeta.stopReason === 'aborted')
      && firstKeptIndex < branchEntries.length - 1

    if (startsWithOrphanTool || isNonTerminalErroredAssistant) {
      let nextIndex = firstKeptIndex
      if (isNonTerminalErroredAssistant) nextIndex++
      while (nextIndex < branchEntries.length) {
        const candidateMeta = getCompactionMessageMeta(branchEntries[nextIndex])
        if (candidateMeta?.role === 'toolResult') {
          nextIndex++
          continue
        }
        if (candidateMeta?.role === 'assistant'
          && (candidateMeta.stopReason === 'error' || candidateMeta.stopReason === 'aborted')
          && nextIndex < branchEntries.length - 1) {
          nextIndex++
          continue
        }
        break
      }
      if (nextIndex < branchEntries.length && nextIndex !== firstKeptIndex) {
        const target = branchEntries[nextIndex]!
        if (target.id) {
          const movedMessages: TMessage[] = []
          for (let i = firstKeptIndex; i < nextIndex; i++) {
            const entry = branchEntries[i]
            if (entry?.type === 'message' && entry.message !== undefined) {
              movedMessages.push(entry.message as TMessage)
            }
          }
          if (movedMessages.length > 0) {
            if (preparation.isSplitTurn) {
              preparation.turnPrefixMessages = [...preparation.turnPrefixMessages, ...movedMessages]
            } else {
              preparation.messagesToSummarize = [...preparation.messagesToSummarize, ...movedMessages]
            }
          }
          preparation.firstKeptEntryId = target.id
          adjustedCutPoint = true
        }
      } else if (startsWithOrphanTool && nextIndex >= branchEntries.length) {
        // Every remaining entry after firstKeptIndex is a toolResult; walk back to its owning valid
        // assistant turn so the kept suffix retains a complete toolCall/toolResult batch.
        let ownerIndex = firstKeptIndex - 1
        while (ownerIndex >= 0) {
          const prev = branchEntries[ownerIndex]
          if (!prev || prev.type === 'compaction') { ownerIndex = -1; break }
          const prevMeta = getCompactionMessageMeta(prev)
          if (prevMeta?.role === 'toolResult') { ownerIndex--; continue }
          if (prevMeta?.role === 'assistant' && prevMeta.stopReason !== 'error' && prevMeta.stopReason !== 'aborted' && prev.id) {
            break
          }
          ownerIndex = -1
          break
        }
        if (ownerIndex >= 0 && branchEntries[ownerIndex]?.id) {
          let restoredCount = 0
          for (let i = ownerIndex; i < firstKeptIndex; i++) {
            if (branchEntries[i]?.type === 'message' && branchEntries[i]?.message !== undefined) restoredCount++
          }
          const sourceList = preparation.isSplitTurn ? preparation.turnPrefixMessages : preparation.messagesToSummarize
          if (restoredCount > 0 && restoredCount < sourceList.length) {
            if (preparation.isSplitTurn) {
              preparation.turnPrefixMessages = preparation.turnPrefixMessages.slice(0, -restoredCount)
            } else {
              preparation.messagesToSummarize = preparation.messagesToSummarize.slice(0, -restoredCount)
            }
            preparation.firstKeptEntryId = branchEntries[ownerIndex]!.id!
            adjustedCutPoint = true
          }
        }
      }
    }
  }

  const maxHistoryChars = limits.maxHistoryChars ?? MAX_COMPACTION_HISTORY_CHARS
  const maxPrefixChars = limits.maxPrefixChars ?? MAX_COMPACTION_PREFIX_CHARS
  const maxPreviousSummaryChars = limits.maxPreviousSummaryChars ?? MAX_PREVIOUS_SUMMARY_CHARS

  const history = boundMessagesForCompaction(preparation.messagesToSummarize, maxHistoryChars)
  if (history.changed) preparation.messagesToSummarize = history.messages

  const prefix = boundMessagesForCompaction(preparation.turnPrefixMessages, maxPrefixChars)
  if (prefix.changed) preparation.turnPrefixMessages = prefix.messages

  let boundedPreviousSummary = false
  if (typeof preparation.previousSummary === 'string' && preparation.previousSummary.length > maxPreviousSummaryChars) {
    preparation.previousSummary = truncateHeadTail(
      preparation.previousSummary,
      maxPreviousSummaryChars,
      len => `\n...[历史摘要过长已截断，原长 ${len} 字符]...\n`,
    )
    boundedPreviousSummary = true
  }

  return {
    adjustedCutPoint,
    boundedHistoryMessages: history.changed,
    boundedTurnPrefixMessages: prefix.changed,
    boundedPreviousSummary,
  }
}

export function computeWireFingerprint(protocol: GatewayProtocol, wire: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(wire)
    if (serialized === undefined) return undefined
    return createHash('sha256').update(protocol).update('\0').update(serialized).digest('hex')
  } catch {
    return undefined
  }
}

export function isCircuitBreakableFailure(reasonCode: RuntimeFailureCode | undefined): reasonCode is RuntimeFailureCode {
  return reasonCode !== undefined && CIRCUIT_BREAKABLE_FAILURE_CODES.has(reasonCode)
}

/**
 * Prevents retrying the exact same rejected (protocol, wire payload) pair after a deterministic
 * client/contract failure or an unshrunk context-overflow rejection.
 */
export class RejectedRequestGuard {
  private readonly rejected = new Map<string, RuntimeFailureCode>()

  private key(protocol: GatewayProtocol, fingerprint: string): string {
    return `${protocol}\0${fingerprint}`
  }

  blockedReason(protocol: GatewayProtocol, fingerprint: string | undefined): RuntimeFailureCode | undefined {
    if (!fingerprint) return undefined
    return this.rejected.get(this.key(protocol, fingerprint))
  }

  recordFailure(protocol: GatewayProtocol, fingerprint: string | undefined, reasonCode: RuntimeFailureCode | undefined): void {
    if (!fingerprint || !isCircuitBreakableFailure(reasonCode)) return
    const key = this.key(protocol, fingerprint)
    this.rejected.delete(key)
    this.rejected.set(key, reasonCode)
    while (this.rejected.size > MAX_REJECTED_REQUEST_FINGERPRINTS) {
      const oldest = this.rejected.keys().next().value
      if (oldest === undefined) break
      this.rejected.delete(oldest)
    }
  }

  clear(): void {
    this.rejected.clear()
  }
}
