import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ScheduledCompletionRequirement, ScheduledDefinition, ScheduledIssue, ScheduledOccurrence, ScheduledOperation, ScheduledOrigin } from '../../src/shared/scheduled-tasks'
import { scheduledDeliveryReceiptSchema } from '../../src/shared/scheduled-tasks'
import { scheduledFilePublicationTool } from '../../src/shared/scheduled-assessment'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorCommandResult, ScheduledToolExecution } from '../domain/connectors'
import { ConnectorInputError } from '../domain/connectors'
import { scheduledWechatFileTargets, scheduledWechatItemKey, type ScheduledWechatItem } from '../domain/scheduled-wechat-delivery'
import { WECHAT_SEND_TOOL } from '../../src/shared/wechat-connector'
import { scheduledReportRecipients } from '../../src/shared/scheduled-report-recipients'
import { scheduledQueryMatches, scheduledQueryRange } from '../domain/scheduled-query-args'
import { sanitizeScheduledModelText } from '../domain/scheduled-failure-evidence'
import { scheduledMetricsFrom, scheduledValueAtPath } from '../domain/scheduled-metrics'
import { z } from 'zod'
export { scheduledFilePublicationTool }

export function scheduledEffectsAuthorized(run: ScheduledOccurrence, definition: ScheduledDefinition | undefined): boolean {
  if (!definition || definition.deleted) return false
  // A manual retry is authorized against the definition revision observed
  // when queued, without resuming a paused schedule or changing its settings.
  return run.manualRetry ? definition.revision === run.manualRetry.definitionRevision
    : definition.pausedAt == null && definition.revision === run.revision
}

function operationIdentity(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
}

function mcpArgumentsMatch(expected: Record<string, unknown> | undefined, actual: Record<string, unknown> | undefined): boolean {
  return !expected || !!actual && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && isDeepStrictEqual(actual[key], value))
}

function mcpTargetHash(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' || value === '') return
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function mcpActionFor(run: ScheduledOccurrence, tool: string, args: Record<string, unknown>) {
  const requirements = run.plan?.completionRequirements ?? []
  const candidates = requirements.filter(item => item.kind === 'action').filter(item => item.tool === tool)
  const matches = candidates.filter(item => {
    if (!item.mcpTarget && !Object.keys(item.mcpArguments ?? {}).length && Object.keys(args).length) return false
    if (!mcpArgumentsMatch(item.mcpArguments, args)) return false
    const target = item.mcpTarget
    if (!target) return true
    const actual = scheduledValueAtPath(args, target.inputPath)
    if (!target.from) return (typeof actual === 'string' || typeof actual === 'number') && String(actual) === item.target
    const proof = run.queryEvidence?.find(entry => entry.id === target.from!.queryId)
    const expected = proof?.mcpTargets?.find(value => value.actionId === item.id)?.valueHash
    return expected !== undefined && mcpTargetHash(actual) === expected
  })
  const action = matches.length === 1 ? matches[0] : undefined
  const queries = requirements.filter(item => item.kind === 'query' && item.tool === tool && mcpArgumentsMatch(item.mcpArguments, args))
  const queryId = matches.length === 0 && queries.length === 1 ? queries[0]?.id : undefined
  if (!action || queries.length) return queryId ? { queryId } : { denied: 'target-unverified' as const }
  if (action.when && !run.queryEvidence?.some(entry => entry.id === action.when!.queryId &&
    entry.conditions.some(condition => condition.actionId === action.id && condition.met))) {
    return { denied: 'condition-not-met' as const }
  }
  return { action, targetHash: action.mcpTarget && mcpTargetHash(scheduledValueAtPath(args, action.mcpTarget.inputPath)) }
}

function resultData(result: ConnectorCommandResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent
  try { return JSON.parse(result.text) } catch { return undefined }
}

function mcpRetrySource(occurrences: readonly ScheduledOccurrence[], run: ScheduledOccurrence, key: string, tool: string, actionId: string) {
  const visited = new Set([run.id])
  let previous = run
  let prior: { source: ScheduledOccurrence; operation: ScheduledOperation } | undefined
  while (previous.manualRetry && previous.manualRetry.kind === undefined && 'sourceRunId' in previous.manualRetry) {
    const id = previous.manualRetry.sourceRunId
    if (visited.has(id)) return { originId: id, prior, incomplete: true }
    visited.add(id)
    const source = occurrences.find(item => item.id === id && item.definitionId === run.definitionId)
    if (!source) return { originId: id, prior, incomplete: true }
    const operation = source.operations?.find(item => !item.mcpQueryId &&
      (item.key === key || item.tool === tool && item.mcpRequirementId === actionId) &&
      (item.status === 'succeeded' || item.status === 'unknown' || item.status === 'submitting'))
    if (!prior && operation) prior = { source, operation }
    previous = source
  }
  return { originId: previous.id, prior }
}

function sameMcpTarget(previous: ScheduledOperation, current: Pick<ScheduledOperation, 'key' | 'target' | 'mcpTargetHash'>): boolean {
  if (previous.target !== current.target) return false
  if (previous.mcpTargetHash) return previous.mcpTargetHash === current.mcpTargetHash
  return !current.mcpTargetHash || previous.key === current.key
}

export async function trackScheduledFilePublication(options: {
  repository: ScheduledRepository; scope: TaskOwnerScope; run: ScheduledOccurrence; name: string; destinationIdentity?: string;
  guard(): void; publish(reconcileOnly?: boolean): Promise<void>; isUncertain(error: unknown): boolean;
}): Promise<void> {
  const { repository, scope, run, name, guard, publish, isUncertain } = options
  const key = createHash('sha256').update(JSON.stringify([scheduledFilePublicationTool, options.destinationIdentity ?? run.input.outputDirectory?.identity, name.normalize('NFC').toLowerCase()])).digest('hex')
  const find = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => data.occurrences.find(item => item.id === run.id && item.revision === run.revision)
  const started = await repository.update(scope, data => {
    guard()
    const current = find(data)
    if (!current || !['running', 'launching', 'waiting_approval', 'cancelling'].includes(current.status)) throw new Error('Scheduled publication is not active.')
    const operations = current.operations ??= []
    const existing = operations.find(item => item.key === key)
    if (existing) return existing.status
    if (operations.length >= 256) throw new Error('Scheduled operation limit reached.')
    const status = current.stopReason ? 'not-executed' : 'submitting'
    operations.push({ key, tool: scheduledFilePublicationTool, ...(/^[^\p{Cc}\p{Bidi_Control}]{1,256}$/u.test(name) ? { target: name } : {}),
      status, ...(current.stopReason ? { reason: 'cancelled' } : {}) })
    return status === 'submitting' ? 'started' : status
  })
  if (started !== 'started' && started !== 'submitting') return
  let result: Pick<ScheduledOperation, 'status' | 'reason'>
  try {
    await publish(started === 'submitting')
    result = { status: 'succeeded' }
  } catch (error) {
    result = started === 'submitting' || isUncertain(error)
      ? { status: 'unknown', reason: 'submission-uncertain' }
      : { status: 'not-executed', reason: 'file-not-published' }
  }
  await repository.update(scope, data => {
    guard()
    const entry = find(data)?.operations?.find(item => item.key === key && item.status === 'submitting')
    if (!entry) throw new Error('Scheduled publication no longer active.')
    Object.assign(entry, result)
  })
}

function existingSubmission(operations: ScheduledOperation[], key: string, messageReplayKey?: string): ScheduledOperation | undefined {
  if (!messageReplayKey) return operations.find(item => item.key === key)
  // Legacy runs may have several paths or argument orders for one message.
  // A pre-dispatch rejection only applies to the exact request, not a corrected copy.
  const matches = operations.filter(item => item.key === key || item.replayKey === messageReplayKey)
  return matches.find(item => item.status === 'submitting' || item.status === 'unknown')
    ?? matches.find(item => item.status === 'succeeded')
    ?? matches.find(item => item.status === 'failed')
    ?? matches.find(item => item.key === key)
}

function reasonForResult(result: ConnectorCommandResult): ScheduledOperation['reason'] {
  return result.scheduledReason ?? (result.executionUncertain ? 'submission-uncertain' : result.notExecuted ? 'not-attempted' : result.isError ? 'platform-rejected' : undefined)
}

type Condition = NonNullable<Extract<ScheduledCompletionRequirement, { kind: 'action' }>['when']>

function evaluateCondition(input: unknown, condition: Condition): boolean | undefined {
  const data = scheduledValueAtPath(input, condition.path)
  const { operator, value } = condition
  if (typeof data !== typeof value || (typeof data === 'object' && data !== null)) return
  if (operator === 'eq' || operator === 'ne') return operator === 'eq' ? data === value : data !== value
  if (typeof data !== 'number' || !Number.isFinite(data) || typeof value !== 'number') return
  return operator === 'lt' ? data < value : operator === 'lte' ? data <= value : operator === 'gt' ? data > value : data >= value
}

function conditionAllowsSubmission(run: ScheduledOccurrence, tool: string, action?: string, target?: string): boolean {
  const actions = run.plan?.completionRequirements?.filter(item => item.kind === 'action') ?? []
  if (!actions.some(item => item.when || item.reportRecipients)) return true
  // A different command or destination must not bypass a conditional action.
  const candidates = actions.filter(item => item.tool === tool && item.action === action &&
    (item.reportRecipients ? !!target && scheduledReportRecipients(run, item)?.includes(target) : item.target === target))
  return candidates.length > 0 && candidates.every(item => {
    if (!item.when) return true
    const queryId = item.when.queryId
    return run.queryEvidence?.some(query => query.id === queryId &&
      query.conditions.some(condition => condition.actionId === item.id && condition.met)) === true
  })
}

const recipientId = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const groupPayload = z.object({ complete: z.literal(true), partial: z.literal(false), hasMore: z.literal(false),
  users: z.array(z.object({ openDingtalkId: recipientId })).max(10000) })
const reportPayload = z.object({ ok: z.literal(true), data: z.object({ complete: z.literal(true), count: z.number().int(),
  reports: z.array(z.object({ reportId: recipientId, creatorUserId: recipientId, createTime: z.number().int() })).max(10000) }),
  meta: z.object({ pagination: z.object({ endpoint_exhausted: z.literal(true) }) }) })
const contactPayload = z.object({ success: z.literal(true), result: z.array(z.object({ userId: recipientId, openDingTalkId: recipientId })).max(10000) })
const reportDetail = z.object({ success: z.literal(true), result: z.object({ report_Id: recipientId, creatorId: recipientId,
  createTime: z.number().int(), report_content: z.array(z.object({ value: z.string(), images: z.array(z.unknown()).optional() })) }) })
const reportReplySubmission = z.object({ ok: z.literal(true), data: z.object({ success: z.literal(true),
  result: z.object({ openTaskId: recipientId }) }) })
const reportReplyConfirmation = z.object({ success: z.literal(true), openTaskId: recipientId, readyForMessageActions: z.literal(true),
  result: z.object({ sendStatus: z.literal('SUCCESS'), openConversationId: recipientId, openMessageId: recipientId }) })

function confirmReportReply(run: ScheduledOccurrence, action: string | undefined, json: unknown, args: readonly string[] | undefined) {
  if (action !== 'chat message query-send-status' && action !== 'chat +messages-query-send-status') return
  const confirmation = reportReplyConfirmation.safeParse(json).data
  if (!confirmation || !args?.some((arg, index) => arg === `--open-task-id=${confirmation.openTaskId}` ||
    arg === '--open-task-id' && args[index + 1] === confirmation.openTaskId)) return
  const operation = run.operations?.find(item => item.tool === 'dingtalk_execute' && item.dingTalkAction === 'chat message send' &&
    item.platformTaskId === confirmation.openTaskId && item.status === 'unknown')
  if (operation) {
    operation.status = 'succeeded'
    delete operation.reason
  }
}

function augmentReportEvidence(run: ScheduledOccurrence, action: string | undefined, json: unknown, args: readonly string[] | undefined) {
  const rules = run.plan?.completionRequirements?.flatMap(item => item.kind === 'action' && item.reportRecipients ? [item.reportRecipients] : []) ?? []
  if (!rules.length) return
  if (action === 'contact user search' || action === 'contact user get') {
    const contacts = contactPayload.safeParse(json).data?.result
    if (!contacts) return
    for (const evidence of run.queryEvidence ?? []) {
      if (!rules.some(rule => rule.groupQueryId === evidence.id) || !evidence.groupMembers) continue
      const entries = new Map((evidence.identities ?? []).map(item => [JSON.stringify(item), item]))
      for (const contact of contacts) {
        const item = { staffId: contact.userId, openId: contact.openDingTalkId }
        entries.set(JSON.stringify(item), item)
      }
      if (entries.size <= 10000) evidence.identities = [...entries.values()]
    }
  }
  if (action === 'report entry get') {
    const detail = reportDetail.safeParse(json).data?.result
    if (!detail || !args?.some((arg, index) => arg === `--report-id=${detail.report_Id}` || arg === '--report-id' && args[index + 1] === detail.report_Id)) return
    for (const evidence of run.queryEvidence ?? []) {
      if (!rules.some(rule => rule.reportQueryId === evidence.id) || !evidence.reportAuthors?.some(report =>
        report.reportId === detail.report_Id && report.staffId === detail.creatorId && report.createTime === detail.createTime)) continue
      evidence.readReports = [...(evidence.readReports ?? []).filter(item => item.reportId !== detail.report_Id),
        { reportId: detail.report_Id, hasContent: detail.report_content.some(field => !!field.value.trim() || !!field.images?.length) }]
    }
  }
}

export function scheduledOperationIssue(run: ScheduledOccurrence, workCompleted = false): ScheduledIssue | undefined {
  if (workCompleted) return undefined
  if (run.operations?.some(item => item.status === 'unknown' || item.status === 'submitting')) {
    return { code: 'SCHEDULED_OPERATION_UNKNOWN', action: 'fail', outcomeUncertain: true, message: '外部操作结果无法确认，本次未自动重发。' }
  }
  if (run.operations?.some(item => item.reason === 'website-authentication-required')) {
    return { code: 'SCHEDULED_WEBSITE_AUTH_REQUIRED', action: 'fail', message: '网站需要登录或人工验证。请在客户端浏览器完成后重试本次执行。' }
  }
  const sent = new Set(run.operations?.filter(item => item.tool === WECHAT_SEND_TOOL && item.status === 'succeeded').map(item => item.wechatItem).filter(Boolean))
  const unresolved = run.operations?.filter(item => item.tool !== WECHAT_SEND_TOOL || !sent.has(item.wechatItem)) ?? []
  if (unresolved.some(item => item.status === 'failed')) {
    return { code: 'SCHEDULED_OPERATION_FAILED', action: 'fail', message: '至少一项外部操作未成功，请查看执行记录。' }
  }
  const unexecuted = unresolved.filter(item => item.status === 'not-executed')
  // A blocked redirect stays in the operation log.
  const blockedRedirect = (item: ScheduledOperation) => item.tool === 'mcp__playwright__browser_navigate' && item.reason === 'browser-redirect-unverified'
  const browserStatus = unexecuted.find(item => item.tool === 'mcp__playwright__browser_navigate' && item.browserHttpStatus)?.browserHttpStatus
  if (browserStatus) return {
    code: 'SCHEDULED_OPERATION_NOT_EXECUTED', action: 'fail',
    message: browserStatus === 404 ? '网页访问失败（HTTP 404），未找到目标页面，请核对任务网址。'
      : `网页访问失败（HTTP ${browserStatus}），请检查目标网站和访问权限。`,
  }
  if (unexecuted.some(item => item.reason !== 'read-diagnostic-rejected' && !blockedRedirect(item))) return {
    code: 'SCHEDULED_OPERATION_NOT_EXECUTED', action: 'fail', message: '至少一项外部操作未执行，请查看执行记录。',
  }
}

export class ScheduledOperations {
  constructor(private readonly repository: ScheduledRepository, private readonly currentScope: () => TaskOwnerScope | null) {}

  bind(scope: TaskOwnerScope, origin: ScheduledOrigin, taskId: string, planHash: string): ScheduledToolExecution {
    const currentOwner = () => {
      const current = this.currentScope()
      return current?.memberId === scope.memberId && current.enterpriseId === scope.enterpriseId
    }
    const occurrence = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => data.occurrences.find(run =>
      run.id === origin.occurrenceId && run.definitionId === origin.definitionId && run.taskId === taskId && `${run.id}:${run.revision}` === planHash)
    const active = (data: Awaited<ReturnType<ScheduledRepository['read']>>, signal?: AbortSignal, tool?: string) => {
      const run = occurrence(data)
      const definition = data.definitions.find(item => item.id === origin.definitionId)
      if (!currentOwner() || signal?.aborted || !run || run.stopReason || !['launching', 'running'].includes(run.status) ||
          !definition || !scheduledEffectsAuthorized(run, definition) ||
          run.operations?.some(item => item.reason === 'website-authentication-required')) return undefined
      if (tool === WECHAT_SEND_TOOL && (run.input.mode === 'empty-text' || definition.input.mode === 'empty-text' ||
          !run.wechatIntent || run.input.goal !== definition.input.goal || JSON.stringify(run.wechatIntent) !== JSON.stringify(definition.wechatIntent))) return undefined
      return run
    }
    const recordBlocked: NonNullable<ScheduledToolExecution['recordBlocked']> = async (tool, reason, browserHttpStatus, target) => {
      const safeTool = /^[a-z0-9_]{1,120}$/i.test(tool) ? tool : 'scheduled_unsupported_tool'
      const safeTarget = target ? sanitizeScheduledModelText(target, 240) : undefined
      const key = createHash('sha256').update(JSON.stringify(['scheduled-blocked', safeTool, reason, ...(safeTarget ? [safeTarget] : [])])).digest('hex')
      await this.repository.update(scope, data => {
        const run = occurrence(data)
        if (!currentOwner() || !run || !['launching', 'running', 'cancelling'].includes(run.status)) return
        const operations = run.operations ??= []
        if (operations.length < 256 && !operations.some(item => item.key === key)) operations.push({
          key, tool: safeTool, status: 'not-executed', reason,
          ...(safeTarget ? { target: safeTarget } : {}),
          ...(browserHttpStatus !== undefined ? { browserHttpStatus } : {}),
        })
      })
    }
    const authorizedWechat = (data: Awaited<ReturnType<ScheduledRepository['read']>>, signal?: AbortSignal, item?: ScheduledWechatItem) => {
      const run = active(data, signal, WECHAT_SEND_TOOL)
      if (!run || !item) return run
      const intent = run.wechatIntent!
      if (item.kind === 'text' && (intent.text === 'summary' || (intent.text && intent.text.literal === item.body))) return run
      if (item.kind === 'file' && intent.file && scheduledWechatFileTargets(run.plan, intent.file).some(target => target.nodeId === item.nodeId && target.fileId === item.fileId)) return run
      return undefined
    }
    const recordQueryResult = (run: ScheduledOccurrence, tool: string, action: string | undefined,
      result: ConnectorCommandResult, args?: readonly string[], mcpArgs?: Record<string, unknown>) => {
      const json = resultData(result)
      const key = createHash('sha256').update(JSON.stringify([tool, action, args, mcpArgs, result.text], operationIdentity)).digest('hex')
      const requirements = run.plan?.completionRequirements ?? []
      const queries = requirements.filter((item): item is Extract<ScheduledCompletionRequirement, { kind: 'query' }> => item.kind === 'query' && item.tool === tool &&
        (!item.action || item.action === action) && scheduledQueryMatches(run, item, args) && mcpArgumentsMatch(item.mcpArguments, mcpArgs))
      const failed = result.isError || result.notExecuted || result.executionUncertain || result.connectorFailure || !result.text.trim()
      if (!failed && tool === 'dingtalk_execute') {
        augmentReportEvidence(run, action, json, args)
        confirmReportReply(run, action, json, args)
      }
      // A call may resolve only one unambiguous plan item. Repeating it cannot fill another slot.
      if (queries.length !== 1) return
      const query = queries[0]
      const evidence = run.queryEvidence ??= []
      const attemptId = query.metrics?.length ? run.attempts.at(-1)?.id : undefined
      if (query.metrics?.length && attemptId && run.metrics) {
        run.metrics = run.metrics.filter(metric => metric.attemptId !== attemptId || metric.source.kind !== 'query' || metric.source.queryId !== query.id)
      }
      if (failed) {
        run.queryEvidence = evidence.filter(entry => entry.id !== query.id)
        return
      }
      const conditions = requirements.flatMap(item => {
        if (item.kind !== 'action' || item.when?.queryId !== query.id) return []
        const met = evaluateCondition(json, item.when)
        return met === undefined ? [] : [{ actionId: item.id, met }]
      })
      const mcpTargets = requirements.flatMap(item => {
        if (item.kind !== 'action' || item.mcpTarget?.from?.queryId !== query.id) return []
        const valueHash = mcpTargetHash(scheduledValueAtPath(json, item.mcpTarget.from.path))
        return valueHash ? [{ actionId: item.id, valueHash }] : []
      })
      const groupRule = requirements.some(item => item.kind === 'action' && item.reportRecipients?.groupQueryId === query.id)
      const reportRule = requirements.some(item => item.kind === 'action' && item.reportRecipients?.reportQueryId === query.id)
      const group = groupRule ? groupPayload.safeParse(json).data : undefined
      const reports = reportRule ? reportPayload.safeParse(json).data?.data : undefined
      const range = reportRule ? scheduledQueryRange(run, query) : undefined
      if (groupRule && !group || reportRule && (!reports || !range || reports.count !== reports.reports.length ||
        reports.reports.some(report => report.createTime < range.from || report.createTime >= range.until))) {
        run.queryEvidence = evidence.filter(entry => entry.id !== query.id)
        return
      }
      const metrics = scheduledMetricsFrom(query.metrics ?? [], json, attemptId, { kind: 'query', queryId: query.id, evidenceKey: key })
      if (metrics.length) run.metrics = [...(run.metrics ?? []), ...metrics].slice(-64)
      run.queryEvidence = [...evidence.filter(entry => entry.id !== query.id), { id: query.id, key, conditions,
        ...(mcpTargets.length ? { mcpTargets } : {}),
        ...(group ? { groupMembers: [...new Set(group.users.map(user => user.openDingtalkId))] } : {}),
        ...(reports ? { reportAuthors: reports.reports.map(report => ({ reportId: report.reportId, staffId: report.creatorUserId, createTime: report.createTime })) } : {}) }]
    }
    const recordQuery: NonNullable<ScheduledToolExecution['recordQuery']> = async (tool, action, result, signal, args) => {
      if (!currentOwner() || signal?.aborted) return
      await this.repository.update(scope, data => {
        const run = active(data, signal)
        if (run) recordQueryResult(run, tool, action, result, args)
      })
    }
    return { isActive: async signal => !!active(await this.repository.read(scope), signal), recordQuery,
      canSendWechat: async (signal, item) => !!authorizedWechat(await this.repository.read(scope), signal, item), recordBlocked, issue: async workCompleted => {
      if (!currentOwner()) throw new Error('Scheduled operation owner changed.')
      const run = occurrence(await this.repository.read(scope))
      if (!currentOwner() || !run) throw new Error('Scheduled operation occurrence unavailable.')
      return scheduledOperationIssue(run, workCompleted)
    }, submit: async (tool, operation, signal, invoke) => {
      const item = operation.wechatItem
      const wechatItem = tool === WECHAT_SEND_TOOL && item ? scheduledWechatItemKey(item) : undefined
      const authorized = (data: Awaited<ReturnType<ScheduledRepository['read']>>) => tool === WECHAT_SEND_TOOL
        ? item && authorizedWechat(data, signal, item) : active(data, signal, tool)
      const key = createHash('sha256').update(JSON.stringify([tool, operation.identity], operationIdentity)).digest('hex')
      const replayKey = operation.replayIdentity && createHash('sha256').update(JSON.stringify([tool, ...operation.replayIdentity])).digest('hex')
      const target = operation.target && /^[^\p{Cc}\p{Bidi_Control}]{1,256}$/u.test(operation.target) ? operation.target : undefined
      const action = operation.dingTalkAction ?? operation.action
      const mcpLabel = operation.mcp?.label.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim().slice(0, 256)
      const baseEntry = { key, tool, ...(wechatItem ? { wechatItem } : {}), ...(target ? { target } : {}),
        ...(mcpLabel ? { mcpLabel } : {}), ...(operation.dingTalkAction ? { dingTalkAction: operation.dingTalkAction } : {}) }
      let idempotencyKey: string | undefined
      const started = await this.repository.update(scope, data => {
        const run = authorized(data)
        if (!run) return 'inactive'
        const mcp = operation.mcp && mcpActionFor(run, tool, operation.mcp.arguments)
        if (mcp?.denied) {
          const blockedKey = createHash('sha256').update(JSON.stringify([key, mcp.denied])).digest('hex')
          const operations = run.operations ??= []
          if (operations.length < 256 && !operations.some(item => item.key === blockedKey)) operations.push({
            ...baseEntry, key: blockedKey, status: 'not-executed', reason: mcp.denied,
          })
          return mcp.denied
        }
        if (!operation.mcp && !conditionAllowsSubmission(run, tool, action, target)) return 'condition-not-met'
        const entry = { ...baseEntry, ...(mcp?.action ? { mcpRequirementId: mcp.action.id, target: mcp.action.target,
          ...(mcp.targetHash ? { mcpTargetHash: mcp.targetHash } : {}) } : {}),
          ...(mcp?.queryId ? { mcpQueryId: mcp.queryId } : {}) }
        const operations = run.operations ??= []
        const dynamicRecipient = run.plan?.completionRequirements?.some(item => item.kind === 'action' &&
          item.reportRecipients && item.tool === tool && item.action === action && !!target)
        if (dynamicRecipient) {
          const previous = operations.filter(item => item.tool === tool && item.dingTalkAction === action && item.target === target)
          if (previous.some(item => item.status === 'unknown' || item.status === 'submitting')) return 'unknown'
          if (previous.some(item => item.status === 'succeeded')) return 'succeeded'
        }
        // WeChat already uses the authorized text or file slot below.
        const existingAction = mcp?.action && operations.find(item => item.tool === tool && item.mcpRequirementId === mcp.action.id &&
          (item.status === 'succeeded' || item.status === 'unknown' || item.status === 'submitting' || item.status === 'failed'))
        const existing = existingAction ?? existingSubmission(operations, key, operation.occurrenceScoped && !wechatItem ? replayKey : undefined)
        if (wechatItem && operations.some(item => item.wechatItem === wechatItem && item.status === 'succeeded' && item.key !== key)) return 'already-delivered'
        if (wechatItem && operations.some(item => item.wechatItem === wechatItem && (item.status === 'unknown' || item.status === 'submitting'))) return 'unknown'
        // Each scheduled message delivery belongs to its occurrence. Other business mutations retain their replay protection.
        const retry = mcp?.action && mcpRetrySource(data.occurrences, run, key, tool, mcp.action.id)
        const previous = retry?.prior
        const uncertain = operation.mcp ? retry?.incomplete || previous && previous.operation.status !== 'succeeded'
          : !run.manualRetry && replayKey && data.occurrences.some(other =>
            other.id !== run.id && other.definitionId === run.definitionId && other.operations?.some(item =>
              item.replayKey === replayKey && (item.status === 'unknown' || item.status === 'submitting')))
        if (!operation.occurrenceScoped && uncertain && (!existing || existing.reason === 'previous-submission-uncertain')) {
          if (!existing && operations.length < 256) operations.push({ ...entry, status: 'not-executed', reason: 'previous-submission-uncertain' })
          return 'previous-submission-uncertain'
        }
        if (existingAction?.status === 'succeeded' && !sameMcpTarget(existingAction, entry)) return 'target-unverified'
        if (existing?.reason === 'previous-submission-uncertain' ||
            existing?.status === 'not-executed' && (existing.reason === 'connection-unavailable' ||
              !!operation.mcp && existing.reason === 'authentication-required')) operations.splice(operations.indexOf(existing), 1)
        else if (existing) return existing.status === 'submitting' ? 'unknown'
          : existing.status === 'not-executed' && (existing.reason === 'read-diagnostic-rejected' || existing.reason === 'diagnostic-rejected') ? existing.reason : existing.status
        if (previous?.operation.status === 'succeeded') {
          if (operations.length >= 256) return 'limit'
          const planned = mcp?.action
          const previousPlan = previous.source.plan.completionRequirements?.find(item =>
            item.kind === 'action' && item.id === previous.operation.mcpRequirementId)
          if (!sameMcpTarget(previous.operation, entry) || previousPlan?.kind !== 'action' || previousPlan.action !== planned?.action ||
              !isDeepStrictEqual(previousPlan.mcpTarget, planned.mcpTarget) || !isDeepStrictEqual(previousPlan.mcpArguments, planned.mcpArguments))
            return 'target-unverified'
          const sameConfirmation = previousPlan?.kind === 'action' && planned && previousPlan.target === planned.target &&
            previousPlan.action === planned.action && isDeepStrictEqual(previousPlan.mcpConfirmation, planned.mcpConfirmation)
          const delivery = planned ? { action: planned.action, target: planned.target,
            confirmation: sameConfirmation && previous.operation.delivery?.confirmation === 'confirmed' ? 'confirmed' as const : 'submitted' as const } : undefined
          operations.push({ ...entry, ...(replayKey ? { replayKey } : {}), status: 'succeeded', ...(delivery ? { delivery } : {}) })
          return 'succeeded'
        }
        // A separate explicit recipient can still be served. Do not assume that
        // writes to the same recipient, or writes with no recipient, are independent.
        if (operations.some(item => (item.status === 'unknown' || item.status === 'submitting') &&
          !(entry.mcpQueryId && item.mcpQueryId && entry.mcpQueryId !== item.mcpQueryId) &&
          (!entry.target || !item.target || item.tool !== entry.tool || item.target === entry.target))) return 'blocked-by-uncertain'
        if (operations.length >= 256) return 'limit'
        operations.push({ ...entry, ...(replayKey ? { replayKey } : {}), status: 'submitting' })
        if (mcp?.action) idempotencyKey = createHash('sha256').update(JSON.stringify([
          'scheduled-custom-mcp', scope.enterpriseId, scope.memberId, run.definitionId, retry?.originId ?? run.id, tool, mcp.action.id,
        ])).digest('hex')
        return 'started'
      })
      if (started !== 'started') return started === 'succeeded'
        ? { text: '该操作在本次定时任务中已成功，不再重复提交。', isError: false }
        : started === 'condition-not-met' ? { text: '未核实触发条件及接收目标，未提交该操作。请检查必要查询结果，不要改用其他方式发送。', isError: true, notExecuted: true, scheduledReason: started }
        : started === 'target-unverified' ? { text: '调用与本次工作计划中的 MCP 工具、参数或目标不匹配，未提交。请检查工作计划。', isError: true, notExecuted: true, scheduledReason: started }
        : started === 'unknown' ? { text: '先前提交结果待核实，未再次提交。', isError: true, executionUncertain: true }
        : started === 'previous-submission-uncertain' ? { text: '此前相同操作的提交结果不明，本次未重复提交。', isError: true, notExecuted: true, scheduledReason: started }
        : started === 'read-diagnostic-rejected' ? { text: '只读排查未执行：客户端不允许调试参数。', isError: true, notExecuted: true, scheduledReason: 'read-diagnostic-rejected' }
        : started === 'diagnostic-rejected' ? { text: '辅助排查未执行：请求未通过客户端校验。', isError: true, notExecuted: true, scheduledReason: 'diagnostic-rejected' }
        : started === 'blocked-by-uncertain' ? { text: '操作未执行：无法确认与先前待核实的操作相互独立。', isError: true, notExecuted: true }
        : tool === WECHAT_SEND_TOOL && started === 'inactive' ? { text: '没有匹配的微信投递授权，或本次定时任务已停止。', isError: true, notExecuted: true }
        : started === 'already-delivered' ? { text: '该微信投递项已成功发送，未重复投递。', isError: true, notExecuted: true }
        : { text: '操作未执行：本次执行已停止、已达操作上限或已有失败记录。', isError: true, notExecuted: true }

      let result: Awaited<ReturnType<typeof invoke>> = { text: '操作未执行：任务已取消或账户已变化。', isError: true, notExecuted: true, scheduledReason: 'cancelled' }
      let rejectedDiagnostic = false
      if (currentOwner() && !signal?.aborted) {
        const latest = await this.repository.read(scope).catch(() => undefined)
        const current = latest && authorized(latest)
        if (!latest) result = { text: '操作未执行：无法确认当前定时任务仍可执行。', isError: true, notExecuted: true }
        else if (current?.operations?.some(item => item.key === key && item.status === 'submitting') &&
            (operation.mcp ? !mcpActionFor(current, tool, operation.mcp.arguments).denied : conditionAllowsSubmission(current, tool, action, target))) {
          try { result = await invoke(idempotencyKey) }
          catch (error) {
            rejectedDiagnostic = error instanceof ConnectorInputError && operation.diagnostic === true
            result = error instanceof ConnectorInputError ? { text: `操作未执行：${error.message}`, isError: true, notExecuted: true,
              scheduledReason: operation.readDiagnostic ? 'read-diagnostic-rejected' : rejectedDiagnostic ? 'diagnostic-rejected' : 'target-unverified' }
              : { text: '外部操作结果待核实，请勿重发。', isError: true, executionUncertain: true }
          }
        }
      }
      let delivery: ScheduledOperation['delivery']
      if (!result.isError && !result.executionUncertain && !result.notExecuted) {
        try {
          const receipt = scheduledDeliveryReceiptSchema.safeParse(result.delivery)
          if (receipt.success && (!target || receipt.data.target === target)) delivery = receipt.data
        } catch { /* Optional evidence must not affect the original operation result. */ }
      }
      try {
        await this.repository.update(scope, data => {
          if (!currentOwner()) throw new Error('Scheduled operation owner changed.')
          const run = occurrence(data)
          const entry = run?.operations?.find(item => item.key === key)
          if (!entry || entry.status !== 'submitting') throw new Error('Scheduled operation no longer active.')
          entry.status = result.executionUncertain ? 'unknown' : result.notExecuted ? 'not-executed' : result.isError ? 'failed' : 'succeeded'
          const reason = reasonForResult(result)
          if (reason) entry.reason = reason
          if (rejectedDiagnostic) entry.impact = 'auxiliary'
          if (delivery) entry.delivery = delivery
          if (entry.status === 'succeeded' && entry.mcpRequirementId) {
            const required = run?.plan.completionRequirements?.find(item => item.kind === 'action' && item.id === entry.mcpRequirementId)
            if (required?.kind === 'action') {
              const confirmation = required.mcpConfirmation
              const confirmed = confirmation && isDeepStrictEqual(scheduledValueAtPath(resultData(result), confirmation.path), confirmation.equals)
              entry.delivery = { action: required.action, target: required.target, confirmation: confirmed ? 'confirmed' : 'submitted' }
            }
          }
          if (entry.status === 'succeeded' && run?.plan?.completionRequirements?.some(item => item.kind === 'action' &&
            item.reportRecipients && item.tool === tool && item.action === action)) {
            let response: unknown
            try { response = JSON.parse(result.text) } catch { /* An unstructured reply cannot confirm delivery. */ }
            const submission = reportReplySubmission.safeParse(response).data
            entry.status = 'unknown'
            entry.reason = 'submission-uncertain'
            if (submission) entry.platformTaskId = submission.data.result.openTaskId
          }
          if (run && entry.status === 'succeeded' && operation.recordSuccessfulQuery && result.text.trim() && active(data, signal) === run) {
            recordQueryResult(run, tool, undefined, result, undefined, operation.mcp?.arguments)
          }
        })
      } catch {
        return { text: '无法保存外部操作结果，请核实后处理，不自动重发。', isError: true, executionUncertain: true }
      }
      return result
    } }
  }
}
