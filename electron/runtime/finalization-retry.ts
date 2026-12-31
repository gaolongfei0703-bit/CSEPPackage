import { AppError } from '../errors/app-error'
import { InvalidTaskTransitionError, TaskScopeError } from './task-manager'

const NON_RETRYABLE_APP_ERRORS = new Set([
  'AUTH_REQUIRED',
  'INVALID_STATE',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'PERMISSION_DENIED',
])

export function isRetryableFinalizationError(error: unknown): boolean {
  if (error instanceof TaskScopeError || error instanceof InvalidTaskTransitionError) return false
  if (error instanceof AppError && NON_RETRYABLE_APP_ERRORS.has(error.code)) return false
  if (error instanceof Error && error.name === 'AbortError') return false
  return true
}

/**
 * Retry transient state-persistence failures during finalization without re-running the task.
 */
export async function retryFinalization<T>(
  operation: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3)
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20)
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (attempt >= attempts || !isRetryableFinalizationError(error)) throw error
      if (baseDelayMs > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, baseDelayMs * attempt))
      }
    }
  }
  throw lastError
}
