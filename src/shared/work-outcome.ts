import { z } from 'zod'
import type { ArrangementExecutionSnapshot } from './types'
import type { ScheduledOccurrence, ScheduledOperation } from './scheduled-tasks'
import { scheduledOperationName, scheduledOperationRows } from './scheduled-operation-outcome'
import { scheduledRunOutcomeUncertain } from './scheduled-task-state'
import { RUNTIME_FAILURE_MESSAGES } from './runtime-feedback'

export const WORK_OUTCOME_STATES = [
  'completed',
  'partial',
  'needs-verification',
  'save-error',
  'failed',
] as const

export type WorkOutcomeState = typeof WORK_OUTCOME_STATES[number]

export const WORK_OUTCOME_LABELS: Record<WorkOutcomeState, string> = {
  completed: '已完成',
  partial: '部分完成',
  'needs-verification': '外部结果待核实',
  'save-error': '成果已生成，状态保存异常',
  failed: '执行失败',
}

export const workOutcomeSummarySchema = z.object({
  state: z.enum(WORK_OUTCOME_STATES),
  label: z.string().trim().min(1).max(120),
  detail: z.string().trim().min(1).max(600).optional(),
  hasArtifacts: z.boolean().optional(),
  completedSteps: z.number().int().nonnegative().optional(),
  totalSteps: z.number().int().nonnegative().optional(),
  unverifiedExternalItems: z.array(z.string().trim().min(1).max(160)).max(16).optional(),
  persistenceIssue: z.boolean().optional(),
}).strict()

export type WorkOutcomeSummary = z.infer<typeof workOutcomeSummarySchema>

export const SCHEDULED_OUTCOME_UNVERIFIED_CODE = 'SCHEDULED_OUTCOME_UNVERIFIED'
export const SCHEDULED_EXTERNAL_UNVERIFIED_CODE = 'SCHEDULED_EXTERNAL_UNVERIFIED'

const UNVERIFIED_SCHEDULED_CODES = new Set([
  SCHEDULED_OUTCOME_UNVERIFIED_CODE,
  SCHEDULED_EXTERNAL_UNVERIFIED_CODE,
  'SCHEDULED_OPERATION_UNKNOWN',
  'EXECUTION_UNCERTAIN',
])

export function workOutcomeLabel(state: WorkOutcomeState, hasArtifacts = true): string {
  if (state === 'save-error' && !hasArtifacts) return '执行已完成，状态保存异常'
  return WORK_OUTCOME_LABELS[state]
}

function artifactSubject(names: readonly string[], count: number): string {
  if (count <= 0) return ''
  if (names.length === 1) return `${names[0]} 已生成`
  if (count === 1) return '报告已生成'
  return `已生成 ${count} 个文件`
}

function channelVerificationLabel(operation: ScheduledOperation): string {
  const action = operation.delivery?.action ?? operation.dingTalkAction ?? ''
  if (operation.tool === 'dingtalk_execute') {
    if (action.includes('chat') || action.includes('send') || action.includes('dm')) return '钉钉发送'
    if (action.includes('aitable')) return '钉钉表格写入'
    return '钉钉操作'
  }
  if (operation.tool === 'wechat_send') return '微信发送'
  if (operation.tool === 'qqmail_execute' || operation.tool === 'mail_assistant_execute') return '邮件发送'
  if (operation.tool === 'feishu_execute') return '飞书操作'
  if (operation.tool === 'wecom_execute') return '企业微信操作'
  if (operation.tool === 'kdocs_execute') return '金山文档写入'
  if (operation.tool === 'scheduled_file_publish') return '产出目录发布'
  if (operation.tool === 'scheduled_external_work') return operation.target?.trim() || '外部操作'
  const fallback = scheduledOperationName(operation)
  return fallback || '外部操作'
}

function uniqueItems(values: readonly string[]): string[] {
  return [...new Set(values.map(v => v.trim()).filter(Boolean))].slice(0, 6)
}

export interface ScheduledOutcomeInput {
  run: Pick<ScheduledOccurrence, 'status' | 'error' | 'operations'> & { plan?: Pick<ScheduledOccurrence['plan'], 'assessmentItems'> }
  execution?: Pick<ArrangementExecutionSnapshot, 'nodes' | 'status'> | null
  deliverables?: ReadonlyArray<{ name: string; category?: 'intermediate' | 'final' | 'unverified' }>
}

/**
 * Resolve a scheduled execution into one of the five unified result states.
 * Returns null while the execution is still active or non-terminal (except blocked/timed_out/cancelled/missed).
 */
export function resolveScheduledOutcome({ run, execution, deliverables = [] }: ScheduledOutcomeInput): WorkOutcomeSummary | null {
  if (!['completed', 'failed', 'review', 'timed_out', 'blocked'].includes(run.status)) return null

  const acceptedFiles = execution?.nodes.flatMap(node => node.finalFiles) ?? []
  const finalDeliverables = deliverables.filter(file => file.category === 'final')
  const nonScratchDeliverables = deliverables.filter(file => file.category !== 'intermediate' && file.category !== 'unverified')
  const visibleDeliverables = acceptedFiles.length > 0
    ? finalDeliverables
    : nonScratchDeliverables.length > 0
      ? nonScratchDeliverables
      : deliverables.filter(file => file.category !== 'intermediate')
  const fileNames = uniqueItems([
    ...acceptedFiles.map(file => file.path.split(/[\\/]/).pop() || file.path),
    ...visibleDeliverables.map(file => file.name),
  ])
  const fileCount = acceptedFiles.length > 0 ? acceptedFiles.length : visibleDeliverables.length
  const hasArtifacts = fileCount > 0
  const completedSteps = execution?.nodes.filter(node => node.status === 'completed').length ?? 0
  const totalSteps = execution?.nodes.length ?? 0

  const rows = scheduledOperationRows(run).filter(row => !row.superseded && row.operation.impact !== 'auxiliary')
  const unverifiedOps = rows.filter(row =>
    row.operation.tool !== 'scheduled_external_work'
    && (row.outcome === 'unknown'
      || row.operation.status === 'unknown' || row.operation.status === 'submitting'),
  )
  const failedOps = rows.filter(row =>
    row.operation.status === 'failed'
    || (row.operation.status === 'not-executed'
      && row.operation.reason !== 'read-diagnostic-rejected'
      && !(row.operation.tool === 'mcp__playwright__browser_navigate' && row.operation.reason === 'browser-redirect-unverified')),
  )
  const succeededExternalOps = rows.filter(row =>
    row.operation.status === 'succeeded' && row.operation.tool !== 'scheduled_file_publish',
  )

  const namedUnverifiedTargets = uniqueItems(
    rows
      .filter(row => row.operation.tool === 'scheduled_external_work' && row.operation.target?.trim())
      .map(row => row.operation.target!.trim()),
  )
  const unverifiedLabels = uniqueItems(unverifiedOps.map(row => channelVerificationLabel(row.operation)))
  const failedLabels = uniqueItems(failedOps
    .filter(row => !(run.status === 'completed' && row.operation.tool === 'scheduled_external_work'))
    .map(row => channelVerificationLabel(row.operation)))
  const filePrefix = artifactSubject(fileNames, fileCount)

  const code = run.error?.code ?? ''
  const isUncertain = scheduledRunOutcomeUncertain(run) || UNVERIFIED_SCHEDULED_CODES.has(code) || unverifiedOps.length > 0

  if (run.status === 'completed') {
    const spuriousLocalMarker = code === SCHEDULED_EXTERNAL_UNVERIFIED_CODE && unverifiedOps.length === 0 && namedUnverifiedTargets.length === 0
    if (isUncertain && !spuriousLocalMarker) {
      const targetLabels = unverifiedLabels.length ? unverifiedLabels
        : namedUnverifiedTargets.length ? namedUnverifiedTargets
          : succeededExternalOps.length ? uniqueItems(succeededExternalOps.map(row => channelVerificationLabel(row.operation)))
            : ['外部操作']
      const parts = [filePrefix, `${targetLabels.join('、')}待核实`].filter(Boolean)
      return {
        state: 'needs-verification',
        label: WORK_OUTCOME_LABELS['needs-verification'],
        detail: parts.join('，'),
        hasArtifacts,
        ...(totalSteps ? { completedSteps, totalSteps } : {}),
        unverifiedExternalItems: targetLabels,
      }
    }
    const realFailedOps = failedOps.filter(row => row.operation.tool !== 'scheduled_external_work')
    if (realFailedOps.length > 0 && (hasArtifacts || succeededExternalOps.length > 0)) {
      const parts = [filePrefix || '部分操作已完成', `${failedLabels.join('、')}未完成`].filter(Boolean)
      return {
        state: 'partial',
        label: WORK_OUTCOME_LABELS.partial,
        detail: parts.join('，'),
        hasArtifacts,
        ...(totalSteps ? { completedSteps, totalSteps } : {}),
      }
    }
    return {
      state: 'completed',
      label: WORK_OUTCOME_LABELS.completed,
      ...(filePrefix ? { detail: filePrefix } : {}),
      hasArtifacts,
      ...(totalSteps ? { completedSteps, totalSteps } : {}),
    }
  }

  if (isUncertain) {
    const targetLabels = unverifiedLabels.length ? unverifiedLabels
      : namedUnverifiedTargets.length ? namedUnverifiedTargets
        : succeededExternalOps.length ? uniqueItems(succeededExternalOps.map(row => channelVerificationLabel(row.operation)))
          : failedLabels.length ? failedLabels
            : ['外部操作']
    const parts = [filePrefix, `${targetLabels.join('、')}待核实`].filter(Boolean)
    return {
      state: 'needs-verification',
      label: WORK_OUTCOME_LABELS['needs-verification'],
      detail: `${parts.join('，')}，请先核实实际结果，避免重复执行`,
      hasArtifacts,
      ...(totalSteps ? { completedSteps, totalSteps } : {}),
      unverifiedExternalItems: targetLabels,
    }
  }

  if (hasArtifacts || (completedSteps > 0 && totalSteps > 1) || succeededExternalOps.length > 0) {
    const completedPart = filePrefix
      || (completedSteps > 0 && totalSteps > 0 ? `已完成 ${completedSteps}/${totalSteps} 个步骤` : '部分操作已执行')
    const missingPart = code === 'SCHEDULED_OUTPUT_NOT_DELIVERED'
      ? '未能发布到指定目录'
      : failedLabels.length ? `${failedLabels.join('、')}未完成`
        : run.error?.message?.trim() || '后续验收未完成'
    return {
      state: 'partial',
      label: WORK_OUTCOME_LABELS.partial,
      detail: `${completedPart}，${missingPart}`,
      hasArtifacts,
      ...(totalSteps ? { completedSteps, totalSteps } : {}),
    }
  }

  return {
    state: 'failed',
    label: WORK_OUTCOME_LABELS.failed,
    ...(run.error?.message?.trim() ? { detail: run.error.message.trim() } : {}),
    hasArtifacts: false,
    ...(totalSteps ? { completedSteps, totalSteps } : {}),
  }
}

export interface WorkOutcomeInput {
  kind: 'conversation' | 'flow'
  status: string
  isActive?: boolean
  stopReason?: string | null
  outcomeSummary?: WorkOutcomeSummary | null
  deliverables?: ReadonlyArray<{ name: string; category?: 'intermediate' | 'final' | 'unverified' }>
  cloudDocuments?: ReadonlyArray<{ name: string }>
  steps?: ReadonlyArray<{ state: string }>
  arrangementExecution?: ArrangementExecutionSnapshot | null
  scheduledRun?: ScheduledOutcomeInput['run']
}

/**
 * Single unified outcome resolver for conversations, arrangements, and scheduled executions.
 * Returns null while work is actively running, arranging, paused by user, or waiting for input.
 */
export function resolveWorkOutcome(input: WorkOutcomeInput): WorkOutcomeSummary | null {
  if (input.isActive) return null
  if (input.scheduledRun) {
    return resolveScheduledOutcome({
      run: input.scheduledRun,
      execution: input.arrangementExecution,
      deliverables: input.deliverables,
    })
  }

  const persisted = input.outcomeSummary ?? null
  const finalDeliverables = (input.deliverables ?? []).filter(file => file.category !== 'intermediate')
  const fileNames = uniqueItems([
    ...finalDeliverables.map(file => file.name),
    ...(input.cloudDocuments ?? []).map(doc => doc.name),
  ])
  const artifactCount = finalDeliverables.length + (input.cloudDocuments?.length ?? 0)
  const hasArtifacts = artifactCount > 0 || persisted?.hasArtifacts === true

  if (persisted && (input.status === 'completed' || input.status === 'failed')) {
    if (persisted.state === 'save-error' || persisted.state === 'needs-verification' || persisted.state === 'partial') {
      return persisted
    }
  }

  if (input.status === 'completed') {
    return persisted ?? {
      state: 'completed',
      label: WORK_OUTCOME_LABELS.completed,
      hasArtifacts,
    }
  }

  if (input.status !== 'failed') return null

  const reason = input.stopReason?.trim() ?? ''
  if (reason === RUNTIME_FAILURE_MESSAGES.SIDE_EFFECT_UNCONFIRMED || /尚未确认|待核实/.test(reason)) {
    const prefix = artifactSubject(fileNames, artifactCount)
    return {
      state: 'needs-verification',
      label: WORK_OUTCOME_LABELS['needs-verification'],
      detail: prefix ? `${prefix}，外部结果待核实，请先核实后再决定是否重试` : reason || '外部操作结果待核实，请先核实后再决定是否重试',
      hasArtifacts,
    }
  }

  if (input.kind === 'flow') {
    const totalSteps = input.steps?.length ?? input.arrangementExecution?.nodes.length ?? 0
    const completedSteps = input.steps?.length
      ? input.steps.filter(step => step.state === 'done').length
      : input.arrangementExecution?.nodes.filter(node => node.status === 'completed').length ?? 0
    if (completedSteps > 0 || hasArtifacts) {
      const parts = [
        completedSteps > 0 && totalSteps > 0 ? `已完成 ${completedSteps}/${totalSteps} 个步骤` : '',
        artifactSubject(fileNames, artifactCount),
      ].filter(Boolean)
      return {
        state: 'partial',
        label: WORK_OUTCOME_LABELS.partial,
        detail: `${parts.join('，')}，其余步骤未完成，已保留已完成成果`,
        hasArtifacts,
        ...(totalSteps ? { completedSteps, totalSteps } : {}),
      }
    }
  } else if (hasArtifacts) {
    return {
      state: 'partial',
      label: WORK_OUTCOME_LABELS.partial,
      detail: `${artifactSubject(fileNames, artifactCount)}，后续步骤执行失败，已保留已生成文件`,
      hasArtifacts: true,
    }
  }

  return persisted ?? {
    state: 'failed',
    label: WORK_OUTCOME_LABELS.failed,
    ...(reason ? { detail: reason } : {}),
    hasArtifacts: false,
  }
}
