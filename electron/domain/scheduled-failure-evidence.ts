import type { ScheduledIssue } from '../../src/shared/scheduled-tasks'
import type { TaskExecutionEvent } from '../../src/shared/types'
import { redactModelTraceText } from '../common/redact'
import type { ArrangementExecutionState } from './arrangement-execution'
import { ScheduledConnectorError } from './connectors'

const genericFailures = new Set(['SCHEDULED_OUTCOME_MISSING', 'SCHEDULED_OPERATION_NOT_EXECUTED', 'SCHEDULED_OPERATION_FAILED'])
export const scheduledExternalWorkTool = 'scheduled_external_work'

export function sanitizeScheduledModelText(value: string, maxLength = 500): string | undefined {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || /[{}]|```|^\[|[\p{Bidi_Control}]/u.test(trimmed)) return undefined
  const message = redactModelTraceText(trimmed).replace(/https?:\/\/\S+/gi, '[redacted-url]').replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return message || undefined
}

export function sanitizeScheduledUnverifiedItems(items: readonly string[] | undefined): string | undefined {
  if (!items?.length) return undefined
  const sanitized = [...new Set(items
    .map(item => sanitizeScheduledModelText(item, 160))
    .filter((item): item is string => Boolean(item))
    .map(item => item.slice(0, 80)))]
  if (!sanitized.length) return undefined
  return sanitized.join('、').slice(0, 200)
}

/** Live settlement and checkpoint inspection must interpret the same run evidence. */
export class ScheduledFailureEvidence {
  private readonly blockedRuns = new Set<string>()
  private readonly connectors = new Map<string, 'authorization-changed' | 'authentication-required' | 'unavailable'>()

  observe(event: TaskExecutionEvent): void {
    if (!event.data || typeof event.data !== 'object') return
    const { toolName, operation, outcome } = event.data as Record<string, unknown>
    if (event.type === 'scheduled_operation_failed' && toolName === scheduledExternalWorkTool) this.blockedRuns.add(event.runId)
    if (event.type !== 'scheduled_connector_outcome' || typeof operation !== 'string' || !operation) return
    if (outcome === 'succeeded') this.connectors.delete(operation)
    else if (outcome === 'unavailable' || outcome === 'authorization-changed' || outcome === 'authentication-required') this.connectors.set(operation, outcome)
  }

  get connectorError(): ScheduledConnectorError | undefined {
    if (!this.connectors.size) return
    const failures = [...this.connectors.values()]
    return new ScheduledConnectorError(failures.includes('authentication-required') ? 'authentication-required'
      : failures.includes('authorization-changed') ? 'authorization-changed' : 'unavailable')
  }

  explain(issue: ScheduledIssue, state?: ArrangementExecutionState): ScheduledIssue {
    if (issue.action !== 'fail' || issue.outcomeUncertain || !genericFailures.has(issue.code)) return issue
    const connector = this.connectorError
    if (connector) return { ...issue, message: connector.message }
    if (state?.status !== 'completed' || !this.blockedRuns.size) return issue
    // A previous attempt or an unrelated successful node cannot explain this failure.
    for (const { status, delivery } of state.nodes) {
      if (status !== 'completed' || !delivery?.acceptedRunId || !this.blockedRuns.has(delivery.acceptedRunId)) continue
      const summary = delivery.summary?.trim()
      if (!summary || summary.length > 500 || /[{}]|```|^\[|[\p{Bidi_Control}]/u.test(summary)) continue
      const message = redactModelTraceText(summary).replace(/https?:\/\/\S+/gi, '[redacted-url]').replace(/[\s\p{Cc}]+/gu, ' ').trim()
      if (message) return { ...issue, message }
    }
    return issue
  }
}
