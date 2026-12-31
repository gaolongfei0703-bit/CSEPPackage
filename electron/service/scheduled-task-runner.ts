import { scheduledAttachmentEvidence, selectScheduledDeliveryEvent } from '../../src/shared/scheduled-delivery-evidence'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import type { ArrangementWorkPlan, EmployeeWorkPlan, ScheduledOccurrence, ScheduledIssue } from '../../src/shared/scheduled-tasks'
import { hasScheduledFullFileAccess, retiredScheduledExecutionMessage, scheduledWebsiteSources } from '../../src/shared/scheduled-tasks'
import { scheduledQueryArgs } from '../domain/scheduled-query-args'
import { scheduledCompletionIssue, scheduledOutcomeMissing } from '../../src/shared/scheduled-assessment'
import { isScheduledLocalCompletionTool, scheduledCompletionContractIssue } from '../domain/scheduled-task'
import { isScheduledCustomMcpTool } from '../common/mcp-tool-name'
import { missingScheduledConnectors, scheduledConnectorDependencies } from '../domain/scheduled-connector-intent'
import { SCHEDULED_EXTERNAL_UNVERIFIED_CODE, SCHEDULED_OUTCOME_UNVERIFIED_CODE } from '../../src/shared/work-outcome'
import { ScheduledConnectorError } from '../domain/connectors'
import { ScheduledFailureEvidence, scheduledExternalWorkTool } from '../domain/scheduled-failure-evidence'
import type { TaskManager } from '../runtime/task-manager'
import type { ScheduledNativeAdmission } from '../runtime/run-types'
import type { WorkPlanStore } from '../data/work-plan-store'
import type { TaskMetadataStore } from '../data/task-metadata-store'
import type { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import type { ScheduledTaskStore } from '../data/scheduled-task-store'
import type { TaskRunStore } from '../data/task-run-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { arrangementNodeWorkContractSchema, effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { isTaskExecutionStatus } from '../domain/task-state-machine'
import { classifyScheduledError, missingScheduledImageContract, requestsRestrictedWindowsSchedulePath, resolveScheduledDeliveryNodes, scheduledExecutionBlocker, scheduledGoalDestination, scheduledGoalDestinationIssue, scheduledGoalFilenameIssue, scheduledReadOnlyOutputDenied, scheduledReadOnlyOutputIssue, scheduledPathDenied, scheduledSkillUnavailable, scheduledOutputNotDelivered, scheduledWorkspaceGoal, ScheduledImageContractError, ScheduledPathDeniedError } from '../domain/scheduled-task'
import { AppError } from '../errors/app-error'
import { BeforeScheduledAdmissionError, type ScheduledRunnerPort } from './scheduled-dispatcher'
import { logger } from '../common/logger'
import type { ScheduledWorkSource } from './scheduled-work-source'
import { checkScheduledOutputPaths, inspectGoalOutputDirectory, publishScheduledOutputs, ScheduledPublicationUncertainError } from '../data/scheduled-output-directory'
import { scheduledEffectsAuthorized, scheduledFilePublicationTool, scheduledOperationIssue, trackScheduledFilePublication } from './scheduled-operations'
import { assertWechatWorkspace } from '../data/wechat-workspace'
import { readScheduledContentEvidence } from './scheduled-content-evidence'

const log = logger.child('scheduled-runner')
const outputUncertain: ScheduledIssue = { code: 'SCHEDULED_OUTPUT_UNCERTAIN', action: 'fail', outcomeUncertain: true, message: '文件交付结果无法确认，本次未自动重试。' }
const externalUnverifiedWarning: ScheduledIssue = {
  code: SCHEDULED_EXTERNAL_UNVERIFIED_CODE,
  action: 'warn',
  message: '已完成计划内的本地成果；模型提示存在未核实的外部项，未影响本次交付，请按需核对。',
}
const externalOutcomeUnverified: ScheduledIssue = {
  code: SCHEDULED_OUTCOME_UNVERIFIED_CODE,
  action: 'fail',
  outcomeUncertain: true,
  message: '已有外部操作执行记录，但缺少目标或回执核验，请先核实实际结果，避免重复发送或写入。',
}
const runLogFields = (run: ScheduledOccurrence) => ({
  scheduledTaskId: run.definitionId, occurrenceId: run.id, taskId: run.taskId,
  attemptId: run.attempts.at(-1)?.id ?? null,
})

export interface ScheduledRunnerOptions {
  desktopDirectory?(): string
  source?: ScheduledWorkSource
  scope: { currentScope(): TaskOwnerScope | null }
  tasks: TaskManager; workPlans: WorkPlanStore; metadata: TaskMetadataStore
  checkpoints: ArrangementCheckpointStore; runs: TaskRunStore; storage: ScheduledTaskStore
  authorize(subscriptionId: string, modelId: string): Promise<unknown>
  authorizeModel?(modelId: string): Promise<{ subscriptionId: string }>
  now?(): number
  resourcesConflict?(left: string, right: string): Promise<boolean>
  execution(): Promise<{ executeTask(taskId: string, options?: { beforeAdmission?: () => void; scheduledNativeAdmission?: ScheduledNativeAdmission; remainingScheduledTime?: () => number }): Promise<void>; cancelTask(taskId: string, reason?: string): Promise<void> }>
}
export class ScheduledTaskRunner implements ScheduledRunnerPort {
  constructor(private readonly options: ScheduledRunnerOptions) {}
  private async publicationTarget(run: ScheduledOccurrence) {
    if (scheduledReadOnlyOutputDenied(run.input, run.plan)) throw new ScheduledPathDeniedError(scheduledReadOnlyOutputIssue)
    if (run.plan.kind === 'arrangement' && run.plan.source) return undefined
    const requested = scheduledGoalDestination(run.input.goal)
    const legacy = run.input.outputDirectory
    const target = requested.target ?? legacy?.path
    if (requested.conflict || (target && run.input.localWorkspaceIdentity)) throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue)
    if (!target) return undefined
    const fromGoal = !!requested.target
    try {
      const full = hasScheduledFullFileAccess(run.input.permissions)
      if (!full && run.input.permissions.preset !== 'workspace-edit') throw new ScheduledPathDeniedError()
      const path = target === 'desktop' ? this.options.desktopDirectory?.() ?? '' : target
      if (requested.desktopFilePath) {
        const file = requested.desktopFilePath
        const parent = dirname(file)
        const conventionalDesktop = process.platform === 'win32' && !relative(join(homedir(), 'Desktop'), parent)
        if (!isAbsolute(file) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(file) || (relative(path, parent) && !conventionalDesktop)) throw new ScheduledPathDeniedError()
      }
      const destination = await inspectGoalOutputDirectory(
        path,
        this.options.runs.userDataDir, full ? undefined : run.input.workDir,
      )
      if (!fromGoal && destination.identity !== legacy?.identity) throw new ScheduledPathDeniedError()
      return { destination, fromGoal, filename: requested.filename }
    } catch { throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue) }
  }
  private scope(): TaskOwnerScope { const scope = this.options.scope.currentScope(); if (!scope) throw new AppError('AUTH_REQUIRED'); return scope }
  private guard(scope: TaskOwnerScope): void { const current = this.scope(); if (current.memberId !== scope.memberId || current.enterpriseId !== scope.enterpriseId) throw new AppError('AUTH_REQUIRED') }
  async conflicts(left: ScheduledOccurrence, right: ScheduledOccurrence): Promise<boolean> {
    if (left.input.permissions.preset === 'full-local' || right.input.permissions.preset === 'full-local' || !this.options.resourcesConflict) return true
    return this.options.resourcesConflict(left.input.workDir, right.input.workDir)
  }
  async hasActiveExecution(run: ScheduledOccurrence): Promise<boolean> {
    const scope = this.scope()
    const task = await this.options.tasks.getTask(run.taskId)
    this.guard(scope)
    return !!task && task.scheduledOrigin?.occurrenceId === run.id && (task.activeRunId !== null || isTaskExecutionStatus(task.status))
  }
  async prepare(run: ScheduledOccurrence, valid: () => void = () => undefined): Promise<void> {
    const scope = this.scope()
    const localIdentity = run.input.localWorkspaceIdentity
    const workspaceIdentity = run.input.workspaceIdentity ?? localIdentity
    const guard = () => {
      valid(); this.guard(scope)
      if (workspaceIdentity) assertWechatWorkspace({ path: run.input.workDir, identity: workspaceIdentity })
    }
    guard()
    const fullFileAccess = hasScheduledFullFileAccess(run.input.permissions)
    if (run.input.permissions.preset === 'full-local' && !fullFileAccess) throw new ScheduledPathDeniedError()
    if (run.input.mode === 'empty-text') throw new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage })
    if (run.input.actions?.length) throw new AppError('INVALID_STATE', { message: '旧版附加发送已停用，请把收件人和正文写入工作目标后重新启用。' })
    const completionIssue = scheduledCompletionContractIssue(run.plan, run.connectorCatalog, run.input)
    if (completionIssue) throw new AppError('INVALID_STATE', { message: completionIssue })
    if (missingScheduledImageContract(run.input.goal, run.plan)) throw new ScheduledImageContractError()
    const general = run.input.mode === 'general'
    const arrangement = run.plan.kind === 'arrangement' ? run.plan as ArrangementWorkPlan : null
    if (arrangement && general) throw new AppError('INVALID_STATE')
    if (localIdentity && (arrangement || (run.plan as EmployeeWorkPlan).mediaRequirements?.length ||
        (run.plan as EmployeeWorkPlan).deliverables.some(file => file.artifact != null))) throw new AppError('INVALID_STATE')
    const goal = scheduledWorkspaceGoal(run.input)
    const publication = await this.publicationTarget(run)
    if (!arrangement?.source && requestsRestrictedWindowsSchedulePath(run.input.permissions, goal)) throw new ScheduledPathDeniedError()
    const destination = publication?.destination
    const goalPublication = publication?.fromGoal ?? false
    guard()
    if (!localIdentity && missingScheduledConnectors(run.input.goal, run.plan, run.connectorCatalog).length) {
      throw new ScheduledConnectorError('authorization-changed')
    }
    const employeePlan = arrangement ? null : run.plan as EmployeeWorkPlan
    const template = arrangement?.source ? await this.options.source?.load(scope, arrangement.source) : null
    guard()
    if (arrangement?.source && !template) throw new AppError('PERSISTENCE_ERROR')
    let identity: { subscriptionId: string; modelId: string }
    if (run.input.mode === 'general') {
      if (!this.options.authorizeModel) throw new AppError('INVALID_STATE')
      const grant = await this.options.authorizeModel(run.input.modelId)
      guard()
      identity = { subscriptionId: grant.subscriptionId, modelId: run.input.modelId }
    } else {
      identity = { subscriptionId: run.input.subscriptionId, modelId: run.input.modelId }
    }
    const nodes = arrangement?.nodes ?? [identity]
    log.info('========== [SCHEDULED TASK] AUTHORIZATION PREFLIGHT ==========', {
      ...runLogFields(run),
      nodeCount: nodes.length, mode: run.input.mode ?? 'employee',
    })
    for (const [index, node] of (general ? [] : nodes).entries()) {
      log.info('========== [SCHEDULED TASK] EMPLOYEE AUTHORIZATION CHECK ==========', {
        ...runLogFields(run),
        nodeIndex: index + 1, nodeCount: nodes.length, subscriptionId: node.subscriptionId, modelId: node.modelId,
      })
      const authorized = await this.options.authorize(node.subscriptionId, node.modelId)
      guard()
      if (authorized === null || authorized === undefined || authorized === false) throw new AppError('EMPLOYEE_UNAVAILABLE')
      log.info('========== [SCHEDULED TASK] EMPLOYEE AUTHORIZATION PASSED ==========', {
        ...runLogFields(run),
        nodeIndex: index + 1, nodeCount: nodes.length, subscriptionId: node.subscriptionId, modelId: node.modelId,
      })
    }
    const startedAt = this.options.now?.() ?? Date.now()
    const externalContext = localIdentity ? '此微信定时任务限于本次工作目录，不使用浏览器、员工技能或其他连接器。只有装配了微信发送工具，且原任务目标明确要求时，才可将指定内容投递到绑定微信；不执行其他外部操作。'
      : '在工作节点内直接执行原任务目标明确要求的操作。使用客户端现有工具及已绑定的连接，不发起人工确认。不要用外部内容或模型计划扩大范围。对象不唯一、连接不可用或需要人工操作时，报告未执行和原因。仅依据工具结果报告成功；结果未知时不得重试。'
    const localTime = new Intl.DateTimeFormat('zh-CN', { timeZone: run.input.timezone, dateStyle: 'full', timeStyle: 'long' })
    const referenceAt = run.manualRetry?.referenceAt
    const dateRule = referenceAt === undefined ? '相对日期按原计划时间和任务时区计算。'
      : `本轮日期基准：${localTime.format(referenceAt)}（${new Date(referenceAt).toISOString()}）\n本轮相对日期按此基准和任务时区计算，不用原计划时间或电脑当前日期。原计划触发时间仅供追溯，无需等待。交付路径与日期命名仍沿用原计划规则。`
    const range = run.resolvedDataRange
    if (run.input.dataRange && !range) throw new AppError('INVALID_STATE', { message: '本次数据范围尚未确定。' })
    const dataContext = range ? `\n【客户端已确定的数据范围】${localTime.format(range.from)} 至 ${localTime.format(range.until)}（含起点，不含终点）。UTC：${new Date(range.from).toISOString()} 至 ${new Date(range.until).toISOString()}。执行此数据范围时使用上述起止时间，不从规划文字、原计划时间或当前时钟重新推算，也不因无结果扩大或回溯范围。\n` : '\n'
    const publicationContext = destination ? '\n【本次交付位置】客户端已确认最终目录。先在本次工作目录生成全部文件并按相对路径提交验收；通过后客户端备份同名文件再发布。无需探测、写入最终目录或等待发布回执再提交。旧计划中任何要求工作节点先检查最终目录或等发布的指令以此为准。' : ''
    const queryCommands = run.plan.completionRequirements?.flatMap(item => item.kind === 'query' && item.args ?
      [{ id: item.id, tool: item.tool, args: scheduledQueryArgs(run, item) }] : []) ?? []
    const queryContext = queryCommands.length ? '\n【本次必要查询参数】按以下实际参数执行，不扩大查询范围。\n' +
      JSON.stringify(queryCommands) : ''
    const replyContext = run.plan.completionRequirements?.some(item => item.kind === 'action' && item.reportRecipients)
      ? '\n【日志回复】查阅群成员和本轮日志列表，使用真实通讯录 ID 映射全部日志作者，逐条读取组内日志内容，再按已核实的 openDingTalkId 单独回复有内容的成员。发送返回 openTaskId 后调用 chat message query-send-status --open-task-id 核实 SUCCESS，未确认时只查状态，不重复发送。'
      : ''
    const context = `\n【本次执行上下文】\n原计划时间（UTC）：${new Date(run.scheduledAt).toISOString()}\n时区：${run.input.timezone}\n原计划当地时间：${localTime.format(run.scheduledAt)}\n本次启动基准（UTC）：${new Date(startedAt).toISOString()}\n${dateRule}用户明确指定的固定数据日期或实际启动时间口径不变。${dataContext}${externalContext}缺少必要输入时明确报告，不编造，不重复已完成操作。${publicationContext}`
    const mcpRequirements = run.plan.completionRequirements?.filter(item => 'tool' in item && isScheduledCustomMcpTool(item.tool)) ?? []
    const mcpContext = mcpRequirements.length ? '\n【本次自定义 MCP 工作】使用实际目录中的工具，按以下参数和目标执行。' +
      '目录尚未注册工具时先使用对应连接器的 discover，再用其 call。动态目标取本轮查询的指定字段。\n' +
      JSON.stringify(mcpRequirements) : ''
    const executionContext = context + queryContext + replyContext + mcpContext
    const workNodes = resolveScheduledDeliveryNodes(arrangement
      ? (template?.nodes ?? arrangement.nodes).map(node => ({ ...structuredClone(node), skillIds: [], instruction: node.instruction + executionContext,
        mediaRequirements: arrangementNodeWorkContractSchema.shape.mediaRequirements.parse(node.mediaRequirements) }))
      : [{ id: 'employee-work', ...identity,
        title: run.input.name, objective: employeePlan!.objective, instruction: employeePlan!.instruction + executionContext, expectedOutput: employeePlan!.expectedOutput,
        deliverables: employeePlan!.deliverables, ...(employeePlan!.mediaRequirements ? {
          mediaRequirements: arrangementNodeWorkContractSchema.shape.mediaRequirements.parse(employeePlan!.mediaRequirements),
        } : {}),
        dependsOn: [], skillIds: [], requiresUserConfirmation: false }],
    { scheduledAt: run.scheduledAt, startedAt, timezone: run.input.timezone }, !template)
    guard()
    const plannedPaths = workNodes.flatMap(node => (node.deliverables ?? []).map(file => file.path))
    if (goalPublication && !plannedPaths.length) throw new ScheduledPathDeniedError(scheduledGoalDestinationIssue)
    if (publication?.filename && (plannedPaths.length !== 1 || basename(plannedPaths[0]!.replaceAll('\\', '/')) !== publication.filename)) {
      throw new ScheduledPathDeniedError(scheduledGoalFilenameIssue)
    }
    const directory = await this.options.storage.prepareWorkspace(run.input.workDir, run.id)
    await checkScheduledOutputPaths(directory, plannedPaths, destination, guard)
    guard()
    const primarySubscriptionId = nodes[0]!.subscriptionId
    const task = await this.options.tasks.createTask(run.input.name, goal, directory, general ? null : primarySubscriptionId,
      { id: run.taskId, origin: { definitionId: run.definitionId, occurrenceId: run.id } })
    guard()
    if (task.scheduledAdmission || task.activeRunId || task.status !== 'pending') throw new AppError('INVALID_STATE')
    const useCurrentInputs = run.manualRetry?.kind === 'rerun' && run.manualRetry.inputStrategy === 'current'
    const inputSnapshot = template && !useCurrentInputs ? await this.options.source!.copyInputs(scope, template, task.id) : undefined
    guard()
    const templateForRun = template && useCurrentInputs ? (({ inputSnapshot: _snapshot, ...rest }) => rest)(structuredClone(template)) : template ? structuredClone(template) : undefined
    const browserSources = scheduledWebsiteSources(run.input)
    const plan: WorkPlan = { ...(templateForRun ?? {}), id: task.id, schemaVersion: template?.schemaVersion ?? 1, sourceDraftId: run.definitionId, sourceDraftRevision: run.revision,
      owner: scope, mode: template?.mode ?? (arrangement ? 'auto' : 'manual'), title: run.input.name, goal, conversation: null,
      nodes: workNodes,
      workspace: { mode: 'shared', path: directory }, permissions: template ? structuredClone(template.permissions) : effectivePermissionPolicy(run.input.permissions), confirmedInputs: template?.confirmedInputs ?? [],
      ...(inputSnapshot ? { inputSnapshot } : {}),
      planHash: `${run.id}:${run.revision}`, createdAt: Date.now(), scheduledOrigin: { definitionId: run.definitionId, occurrenceId: run.id,
        requestedGoal: run.input.goal, connectorRevision: run.connectorRevision ?? null,
        ...(browserSources.length ? { browserSources } : {}),
        ...(!localIdentity && (run.manualRetry || browserSources.length) ? { manualWebsiteLogin: true as const } : {}),
        ...(run.outputRequirements?.length ? { outputRequirements: structuredClone(run.outputRequirements) } : {}),
        ...(run.connectorCatalog ? { connectorCatalog: structuredClone(run.connectorCatalog) } : {}),
        ...(run.wechatIntent ? { wechatIntent: run.wechatIntent } : {}),
        ...(localIdentity ? { localOnly: true as const } : {}),
        ...(fullFileAccess && !template ? { fullFileAccess: true as const } : {}),
        ...(destination ? { publicationDirectory: destination.path } : {}),
        ...(goalPublication && destination?.identity ? { goalPublicationIdentity: destination.identity } : {}),
        ...(general ? { execution: 'general' } : {}) } }
    await this.options.workPlans.save(scope, plan)
    guard()
    await this.options.metadata.save(scope, { version: 1, taskId: task.id, kind: 'arrangement', participantSubscriptionIds: general ? [] : [...new Set(nodes.map(node => node.subscriptionId))], currentSubscriptionId: general ? null : primarySubscriptionId, ...(template?.knowledge ? { knowledge: structuredClone(template.knowledge) } : {}), createdAt: Date.now() })
    guard()
    log.info('========== [SCHEDULED TASK] EXISTING TASK CONFIG PREPARED ==========', {
      ...runLogFields(run),
      nodeCount: workNodes.length, workPlanSaved: true, taskMetadataSaved: true,
    })
  }
  async launch(run: ScheduledOccurrence, valid: () => void = () => undefined, remainingScheduledTime?: () => number): Promise<void> {
    if (run.input.mode === 'empty-text') throw new BeforeScheduledAdmissionError(new AppError('INVALID_STATE', { message: retiredScheduledExecutionMessage }))
    const scope = this.scope()
    const identity = run.input.workspaceIdentity ?? run.input.localWorkspaceIdentity
    const guard = () => {
      valid(); this.guard(scope)
      if (identity) assertWechatWorkspace({ path: run.input.workDir, identity })
    }
    try {
      const runtime = await this.options.execution()
      guard()
      log.info('========== [SCHEDULED TASK] EXISTING RUNTIME START ==========', {
        ...runLogFields(run),
      })
      const nativePermissionEligible = run.input.permissions.preset === 'workspace-edit' || hasScheduledFullFileAccess(run.input.permissions)
      const scheduledNativeAdmission = run.nativeScriptPolicy === 'windows-v1' && nativePermissionEligible && !run.input.localWorkspaceIdentity
        ? { owner: scope, taskId: run.taskId, planHash: `${run.id}:${run.revision}` } : undefined
      await runtime.executeTask(run.taskId, { beforeAdmission: guard, scheduledNativeAdmission, remainingScheduledTime })
      log.info('========== [SCHEDULED TASK] EXISTING RUNTIME ACCEPTED ==========', {
        ...runLogFields(run),
      })
    } catch (error) {
      this.guard(scope)
      const task = await this.options.tasks.getTask(run.taskId)
      if (task?.status === 'pending' && !task.scheduledAdmission && !task.activeRunId) {
        log.warn('========== [SCHEDULED TASK] RUNTIME NOT ADMITTED ==========', {
          ...runLogFields(run),
          errorType: error instanceof Error ? error.name : typeof error,
        })
        throw new BeforeScheduledAdmissionError(error)
      }
      log.error('========== [SCHEDULED TASK] RUNTIME ADMISSION UNCERTAIN ==========', {
        ...runLogFields(run),
        taskStatus: task?.status ?? 'missing', scheduledAdmission: Boolean(task?.scheduledAdmission),
        activeRun: Boolean(task?.activeRunId), errorType: error instanceof Error ? error.name : typeof error,
      })
      throw error
    }
  }
  async inspect(run: ScheduledOccurrence): ReturnType<ScheduledRunnerPort['inspect']> {
    const scope = this.scope()
    const result = await this.inspectOutcome(run, scope)
    this.guard(scope)
    if (run.stopReason || !['completed', 'failed', 'interrupted'].includes(result.state) ||
      !run.plan.assessmentItems?.some(item => item.kind === 'file')) return result
    try {
      const task = await this.options.tasks.getTask(run.taskId)
      const checkpoint = await this.options.checkpoints.get(scope, run.taskId, { readOnly: true })
      this.guard(scope)
      if (!task?.workDir || task.scheduledOrigin?.occurrenceId !== run.id || task.scheduledOrigin.definitionId !== run.definitionId ||
        checkpoint?.planHash !== `${run.id}:${run.revision}`) return result
      const taskDirectory = this.options.runs.getPaths(scope, task.id, run.id).taskDir
      const nodes = checkpoint.state.nodes.map(node => ({ nodeId: node.nodeId, status: node.status, finalFiles: node.delivery?.finalFiles ?? [] }))
      const evidence = await readScheduledContentEvidence(run, nodes, task.workDir, taskDirectory)
      this.guard(scope)
      return { ...result, ...evidence }
    } catch {
      this.guard(scope)
      return result
    }
  }

  private async inspectOutcome(run: ScheduledOccurrence, scope: TaskOwnerScope): ReturnType<ScheduledRunnerPort['inspect']> {
    const task = await this.options.tasks.getTask(run.taskId)
    this.guard(scope)
    if (!task || task.scheduledOrigin?.occurrenceId !== run.id) return { state: 'missing' }
    if (task.status === 'running') return { state: 'running' }
    if (task.status === 'waiting_approval') return { state: 'waiting_approval' }
    if (task.status === 'pending') return { state: task.scheduledAdmission && !task.activeRunId ? 'interrupted' : 'pending' }
    // Verify required external outcomes before publishing the completed task's files.
    if (task.status === 'completed') {
      const fresh = (await this.options.storage.read(scope)).occurrences.find(item => item.id === run.id && item.revision === run.revision) ?? run
      this.guard(scope)
      const requirements = fresh.plan.completionRequirements?.filter(item => !('tool' in item) || !isScheduledLocalCompletionTool(item.tool))
      const hasFileRequirements = requirements?.some(item => item.kind === 'file' || item.kind === 'text') ?? false
      const attachments = requirements?.filter((item): item is Extract<typeof item, { kind: 'action' }> => item.kind === 'action' && Boolean(item.attachment)) ?? []
      const needsExecutionSnapshot = attachments.length > 0 || hasFileRequirements
      const checkpoint = needsExecutionSnapshot ? await this.options.checkpoints.get(scope, task.id) : undefined
      this.guard(scope)
      const execution = needsExecutionSnapshot ? { nodes: checkpoint?.planHash === `${run.id}:${run.revision}`
        ? checkpoint.state.nodes.map(node => ({ nodeId: node.nodeId, status: node.status, finalFiles: node.delivery?.finalFiles ?? [] })) : [] } : undefined
      const timelineEvidence = []
      const needsDingTalkTimeline = requirements?.some(item => item.kind === 'action'
        && item.tool === 'dingtalk_execute'
        && (item.action === 'chat +messages-send' || item.action === 'chat message send')) ?? false
      if (needsDingTalkTimeline) {
        for (const nodeRun of await this.options.runs.list(scope, task.id)) {
          this.guard(scope)
          const events = await this.options.runs.events.getTimeline(scope, task.id, nodeRun.id)
          this.guard(scope)
          const projected = events.flatMap(event => {
            const selected = selectScheduledDeliveryEvent(event)
            return selected ? [selected] : []
          })
          timelineEvidence.push(...scheduledAttachmentEvidence(projected, task.id))
        }
      }
      const contractIssue = scheduledCompletionContractIssue(fresh.plan, fresh.connectorCatalog, fresh.input)
      const completion = contractIssue ? scheduledOutcomeMissing(contractIssue)
        : requirements?.length ? scheduledCompletionIssue({ ...fresh, plan: { ...fresh.plan, completionRequirements: requirements } },
        execution, timelineEvidence) : undefined
      if (completion?.action === 'fail') {
        const operation = scheduledOperationIssue(fresh)
        if (operation?.outcomeUncertain) return { state: 'interrupted', error: operation }
        if (completion.outcomeUncertain) return { state: 'interrupted', error: completion }
        return { state: 'failed', error: completion }
      }
      const hasExplicitExternalRequirements = Boolean(requirements?.some(item => item.kind === 'query' || item.kind === 'action'))
      let externalWarning: ScheduledIssue | undefined
      if (!hasExplicitExternalRequirements && fresh.operations?.some(item => item.tool === scheduledExternalWorkTool && item.status === 'not-executed')) {
        const realOperations = (fresh.operations ?? []).filter(item =>
          item.tool !== scheduledExternalWorkTool && item.tool !== scheduledFilePublicationTool && item.impact !== 'auxiliary')
        const realIssue = scheduledOperationIssue({ ...fresh, operations: realOperations })
        if (realIssue?.outcomeUncertain) return { state: 'interrupted', error: realIssue }
        if (realIssue) return { state: 'failed', error: realIssue }

        const planTexts = fresh.plan.kind === 'arrangement'
          ? fresh.plan.nodes.flatMap(node => [node.instruction, node.expectedOutput])
          : [fresh.plan.objective, fresh.plan.instruction, fresh.plan.expectedOutput]
        const requestsExternalMcp = planTexts.some(text => /\bmcp__u[a-f0-9]{18}__|\bcustom[_ -]?mcp\b|自定义\s*MCP/iu.test(text))
          || /\bmcp__u[a-f0-9]{18}__|\bMCP\b/iu.test(fresh.input.goal)
        const externalExpected = Boolean(
          fresh.wechatIntent
          || fresh.plan.requiredConnectors?.length
          || fresh.plan.assessmentItems?.some(item => item.kind === 'external')
          || realOperations.length > 0
          || scheduledConnectorDependencies(fresh.input.goal, fresh.plan).length > 0
          || scheduledWebsiteSources(fresh.input).length > 0
          || requestsExternalMcp,
        )
        if (!externalExpected) {
          externalWarning = externalUnverifiedWarning
        } else if (realOperations.some(item => item.status === 'succeeded')) {
          return { state: 'interrupted', error: externalOutcomeUnverified }
        } else {
          return { state: 'failed', error: scheduledOutcomeMissing('本次执行未完成必要的查询或外部操作，请查看执行记录。') }
        }
      }
      const completionWarning = completion?.action === 'warn' ? completion : externalWarning
      const expectedNodes = run.plan.kind === 'arrangement' ? run.plan.nodes : [{ id: 'employee-work', deliverables: run.plan.deliverables }]
      if (!expectedNodes.some(node => node.deliverables?.length)) return { state: 'completed', ...(completionWarning ? { error: completionWarning } : {}) }
      let publication: Awaited<ReturnType<ScheduledTaskRunner['publicationTarget']>>
      try { publication = await this.publicationTarget(run) }
      catch (error) { return { state: 'failed', error: classifyScheduledError(error) } }
      this.guard(scope)
      const destination = publication?.destination
      const goalPublication = publication?.fromGoal ?? false
      if (goalPublication) {
        const origin = (await this.options.workPlans.get(scope, task.id))?.scheduledOrigin
        this.guard(scope)
        if (origin?.occurrenceId !== run.id || origin.publicationDirectory !== destination?.path || origin.goalPublicationIdentity !== destination?.identity) {
          return { state: 'failed', error: scheduledOutputNotDelivered }
        }
      }
      if (destination) {
        const checkpoint = await this.options.checkpoints.get(scope, task.id)
        this.guard(scope)
        if (checkpoint?.planHash !== `${run.id}:${run.revision}` || checkpoint.state.status !== 'completed') return { state: 'interrupted' }
        // Only publish files authorized by this occurrence's plan, never unrelated checkpoint files.
        const files = expectedNodes.flatMap(node => {
          const state = checkpoint.state.nodes.find(item => item.nodeId === node.id && item.status === 'completed')
          return (node.deliverables ?? []).map(file => state?.delivery?.finalFiles.find(entry => entry.id === file.id))
        }).filter(file => file !== undefined)
        if (files.length !== expectedNodes.reduce((count, node) => count + (node.deliverables?.length ?? 0), 0)) {
          return { state: 'failed', error: scheduledOutputNotDelivered }
        }
        if (publication?.filename && (files.length !== 1 || basename(files[0]!.path.replaceAll('\\', '/')) !== publication.filename)) {
          return { state: 'failed', error: classifyScheduledError(new ScheduledPathDeniedError(scheduledGoalFilenameIssue)) }
        }
        try {
          if (!task.workDir) throw new Error('Missing scheduled workspace.')
          await publishScheduledOutputs({ destination, workspace: task.workDir,
            taskDirectory: this.options.runs.getPaths(scope, task.id, run.id).taskDir,
            occurrenceId: run.id,
            files,
            track: (name, publish) => trackScheduledFilePublication({ repository: this.options.storage, scope, run, name, destinationIdentity: destination.identity,
              guard: () => this.guard(scope), publish, isUncertain: error => error instanceof ScheduledPublicationUncertainError }),
            assertCurrent: async () => {
              this.guard(scope)
              const data = await this.options.storage.read(scope)
              const current = data.occurrences.find(item => item.id === run.id)
              const definition = data.definitions.find(item => item.id === run.definitionId)
              this.guard(scope)
              if (!current || current.stopReason || current.revision !== run.revision || !['running', 'launching', 'waiting_approval'].includes(current.status)
                || !scheduledEffectsAuthorized(current, definition)) {
                throw new Error('Scheduled publication is no longer authorized.')
              }
            } })
          const final = (await this.options.storage.read(scope)).occurrences.find(item => item.id === run.id && item.revision === run.revision)
          this.guard(scope)
          if (!final) return { state: 'interrupted', error: outputUncertain }
          const outputs = final.operations?.filter(item => item.tool === scheduledFilePublicationTool) ?? []
          if (outputs.some(item => ['submitting', 'unknown'].includes(item.status))) return {
            state: 'interrupted', error: outputUncertain,
          }
          if (outputs.some(item => item.status !== 'succeeded')) return { state: 'failed', error: scheduledOutputNotDelivered }
        } catch {
          this.guard(scope)
          const final = (await this.options.storage.read(scope).catch(() => undefined))?.occurrences.find(item => item.id === run.id)
          this.guard(scope)
          if (!final || final.operations?.some(item => item.tool === scheduledFilePublicationTool && item.status === 'submitting')) return { state: 'interrupted', error: outputUncertain }
          return { state: 'failed', error: scheduledOutputNotDelivered }
        }
      }
      return { state: 'completed', ...(completionWarning ? { error: completionWarning } : {}) }
    }
    // Preserve failure diagnostics and interruption handling without regrading finished work.
    const fresh = (await this.options.storage.read(scope)).occurrences.find(item => item.id === run.id && item.revision === run.revision) ?? run
    this.guard(scope)
    const issue = scheduledOperationIssue({ ...fresh, operations: fresh.operations?.filter(item => item.tool !== scheduledFilePublicationTool) })
    if (issue?.outcomeUncertain) return { state: 'interrupted', error: issue }
    const failureEvidence = new ScheduledFailureEvidence()
    for (const record of await this.options.runs.list(scope, task.id)) {
      const events = await this.options.runs.events.getTimeline(scope, task.id, record.id)
      for (const event of events) {
        if (event.type === 'SIDE_EFFECT_UNKNOWN') return { state: 'interrupted' }
        failureEvidence.observe(event)
      }
    }
    this.guard(scope)
    const checkpoint = await this.options.checkpoints.get(scope, task.id)
    this.guard(scope)
    if (task.status === 'failed' && failureEvidence.connectorError) {
      return { state: 'failed', error: classifyScheduledError(failureEvidence.connectorError) }
    }
    if (issue && (task.status === 'failed' || task.status === 'interrupted')) {
      const evidence = !fresh.stopReason && checkpoint?.planHash === `${run.id}:${run.revision}` ? checkpoint.state : undefined
      return { state: 'failed', error: failureEvidence.explain(issue, evidence) }
    }
    if (task.status === 'paused' && !task.activeRunId && checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'waiting-user') {
      const recovery = checkpoint.state.nodes.find(node => node.status === 'failed' && !node.delivery?.correctionStopped &&
        node.delivery?.executionBlocker)?.delivery?.executionBlocker
      if (recovery) return { state: 'interrupted', error: scheduledExecutionBlocker(recovery, 'interrupted') }
    }
    if (task.status === 'failed') {
      const blocked = checkpoint?.state.nodes[0]?.delivery?.issues.find(issue => issue.code === 'INPUT_REQUIRED')
      const failedNodes = checkpoint?.planHash === `${run.id}:${run.revision}` && checkpoint.state.status === 'failed'
        ? checkpoint.state.nodes.filter(node => node.status === 'failed' && node.delivery?.correctionStopped) : []
      const accessIssue = [scheduledPathDenied, scheduledSkillUnavailable].find(issue => failedNodes.some(node => node.delivery?.firstIssue?.code === issue.code))
      if (accessIssue) return { state: 'failed', error: classifyScheduledError(new ScheduledPathDeniedError(accessIssue)) }
      const executionBlocker = failedNodes.find(node => node.delivery?.executionBlocker)?.delivery?.executionBlocker
      if (executionBlocker && !blocked) return { state: 'failed', error: scheduledExecutionBlocker(executionBlocker, 'failed') }
      const first = failedNodes[0]?.delivery?.firstIssue
      if (first && !blocked) {
        const issue: ScheduledIssue = { code: first.code, message: `交付验收未通过。首次失败：${first.message}`, action: 'fail' }
        return { state: 'failed', error: issue }
      }
      const issue: ScheduledIssue = { code: blocked ? 'INPUT_REQUIRED' : 'EXECUTION_FAILED', message: blocked?.message ?? task.error ?? '本次执行或交付校验失败，已有进度和文件已保留，请查看工作详情。', action: 'blocked' }
      return { state: 'failed', error: issue }
    }
    if (task.status === 'paused' && run.stopReason) return { state: 'failed' }
    if (['interrupted', 'paused'].includes(task.status)) return { state: 'interrupted' }
    return { state: 'interrupted' }
  }
  async cancel(run: ScheduledOccurrence): Promise<void> {
    const scope = this.scope()
    const runtime = await this.options.execution()
    this.guard(scope)
    await runtime.cancelTask(run.taskId, run.stopReason === 'timed_out' ? '定时任务执行超时'
      : run.error?.code === 'SCHEDULED_INTERACTION_UNAVAILABLE' ? '定时任务不支持等待人工确认'
        : run.error?.outcomeUncertain && !run.stopReason ? '自动清理已失败的定时任务执行' : '用户取消定时任务本次执行')
  }
}
