import { z } from 'zod'
import { apiDiagnosticSchema } from './api-diagnostic'

export const mediaFailureCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/)
export const mediaFailureSchema = z.object({
  code: mediaFailureCodeSchema,
  stage: z.enum(['image-authorization', 'image-quote', 'image-submit', 'image-query', 'image-save',
    'video-authorization', 'video-quote', 'video-submit', 'video-query', 'video-save']),
  businessCode: mediaFailureCodeSchema.optional(),
  gatewayCode: mediaFailureCodeSchema.optional(),
  reasonCode: mediaFailureCodeSchema.optional(),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  message: z.string().max(1000).optional(),
  diagnostic: apiDiagnosticSchema.optional(),
  source: z.enum(['client', 'sep', 'platform', 'adapter', 'pricing', 'sub2api', 'provider', 'upstream', 'authorization']).optional(),
  submissionState: z.literal('not_submitted').optional(),
  billingState: z.enum(['not_reserved', 'reserved', 'settled', 'released', 'reconciling', 'unknown']).optional(),
}).strip()

/** Safe request diagnostics with an optional redacted upstream explanation. */
export type MediaFailure = z.infer<typeof mediaFailureSchema>

const LEGACY_SUBMISSION_STATES = new Set(['submitted', 'unknown'])
const LEGACY_STAGE_SUFFIXES = new Set(['authorization', 'quote', 'submit', 'query', 'save'])

function normalizeFailureCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (mediaFailureCodeSchema.safeParse(trimmed).success) return trimmed
  const normalized = trimmed.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  return mediaFailureCodeSchema.safeParse(normalized).success ? normalized : undefined
}

/**
 * Normalize legacy persisted failure metadata into the current MediaFailure contract.
 * Keeps proven non-submission evidence intact, drops non-rejection legacy submissionState
 * values (such as "submitted" or "unknown"), and fills missing legacy error codes without
 * swallowing non-object corruption.
 */
export function normalizeLegacyMediaFailure(
  value: unknown,
  options: { kind: 'image' | 'video'; defaultStage: MediaFailure['stage']; fallbackCodes?: readonly unknown[] },
): unknown {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const parsed = mediaFailureSchema.safeParse(value)
  if (parsed.success) return parsed.data

  const raw = value as Record<string, unknown>
  const rawSubmissionState = raw.submissionState
  if (rawSubmissionState !== undefined && rawSubmissionState !== null &&
    rawSubmissionState !== 'not_submitted' && !(typeof rawSubmissionState === 'string' && LEGACY_SUBMISSION_STATES.has(rawSubmissionState))) {
    return value
  }

  let stage: MediaFailure['stage']
  const parsedStage = mediaFailureSchema.shape.stage.safeParse(raw.stage)
  if (parsedStage.success) {
    stage = parsedStage.data
  } else if (raw.stage === undefined || raw.stage === null) {
    stage = options.defaultStage
  } else if (typeof raw.stage === 'string' && LEGACY_STAGE_SUFFIXES.has(raw.stage)) {
    stage = `${options.kind}-${raw.stage}` as MediaFailure['stage']
  } else {
    return value
  }

  if (raw.code !== undefined && raw.code !== null && typeof raw.code !== 'string') return value
  const code = [raw.code, raw.businessCode, raw.gatewayCode, raw.reasonCode, ...(options.fallbackCodes ?? [])]
    .map(normalizeFailureCode)
    .find((candidate): candidate is string => candidate !== undefined) ?? 'MEDIA_FAILED'

  const result: MediaFailure = { code, stage }
  const optionalKeys = ['businessCode', 'gatewayCode', 'reasonCode', 'requestId', 'httpStatus', 'message', 'diagnostic', 'source', 'billingState'] as const
  for (const key of optionalKeys) {
    const candidate = raw[key]
    if (candidate === undefined || candidate === null) continue
    const normalizedCandidate = key === 'message' && typeof candidate === 'string' ? candidate.slice(0, 1000) : candidate
    const checked = mediaFailureSchema.shape[key].safeParse(normalizedCandidate)
    if (checked.success && checked.data !== undefined) {
      ;(result as Record<string, unknown>)[key] = checked.data
    }
  }
  if (rawSubmissionState === 'not_submitted') {
    result.submissionState = 'not_submitted'
  }
  return result
}

export function mediaSubmissionRejected(failure: MediaFailure | undefined): boolean {
  return failure?.submissionState === 'not_submitted' &&
    ['image-submit', 'video-submit', 'image-authorization', 'video-authorization'].includes(failure.stage)
}

export function mediaFailureBillingStatus(failure: MediaFailure | undefined): 'NOT_RESERVED' | 'RESERVED' | 'SETTLED' | 'RELEASED' | 'RECONCILING' | 'UNKNOWN' {
  return failure?.billingState ? ({ not_reserved: 'NOT_RESERVED', reserved: 'RESERVED', settled: 'SETTLED',
    released: 'RELEASED', reconciling: 'RECONCILING', unknown: 'UNKNOWN' } as const)[failure.billingState] : 'UNKNOWN'
}

export function mediaFailureNeedsBillingQuery(failure: MediaFailure | undefined): boolean {
  return mediaSubmissionRejected(failure) && ['reserved', 'reconciling', 'unknown'].includes(failure?.billingState ?? 'unknown')
}

export const IMAGE_MISSING_TARGET_MESSAGE = '图片服务判定需要参考图，但没有收到参考图。纯文生图请只描述画面；如需参考图，请添加图片并使用图片编辑。'

export function isImageMissingTargetRejection(failure: MediaFailure | undefined): boolean {
  return failure?.stage === 'image-submit' && failure.source === 'upstream' && failure.httpStatus === 400 &&
    failure.diagnostic?.code === 'upstream_missing_image_target'
}
