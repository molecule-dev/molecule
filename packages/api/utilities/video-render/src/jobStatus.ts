/**
 * Serialize competing in-process status writes for a job.
 *
 * @module
 */

import type { JobStore } from './jobStore.js'
import type { RenderJobStatus } from './types.js'

const pendingByStore = new WeakMap<JobStore, Map<string, Promise<void>>>()

/**
 * Returns whether a job's outcome is already final.
 *
 * @param status - Current render status.
 * @returns Whether the render already has a terminal outcome.
 */
export function isTerminal(status: RenderJobStatus): boolean {
  return (
    status.status === 'completed' || status.status === 'failed' || status.status === 'cancelled'
  )
}

/**
 * Runs an operation while this process holds the job's status lock.
 *
 * @param store - The active status store.
 * @param jobId - Identifier of the render job.
 * @param operation - Operation to run once earlier writes finish.
 * @returns The operation's result.
 */
export async function withJobStatus<T>(
  store: JobStore,
  jobId: string,
  operation: () => Promise<T>,
): Promise<T> {
  let pending = pendingByStore.get(store)
  if (!pending) {
    pending = new Map()
    pendingByStore.set(store, pending)
  }
  const previous = pending.get(jobId)
  let release = (): void => undefined
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  pending.set(jobId, current)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (pending.get(jobId) === current) pending.delete(jobId)
  }
}
