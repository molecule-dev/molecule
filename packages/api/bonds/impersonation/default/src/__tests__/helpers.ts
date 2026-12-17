/**
 * Shared test helpers: a controllable clock, start params and an audit recorder.
 *
 * @module
 */

import type { StartImpersonationParams } from '@molecule/api-impersonation'

import type { ImpersonationAuditEntry } from '../types.js'

/** A clock tests move forward by hand. */
export interface TestClock {
  now: () => Date
  advance: (seconds: number) => void
  ms: () => number
}

/**
 * Creates a clock fixed at `start` until advanced.
 *
 * @param start - Initial time (ISO 8601).
 * @returns The clock.
 */
export const createClock = (start = '2026-12-17T10:00:00.000Z'): TestClock => {
  let current = Date.parse(start)
  return {
    now: () => new Date(current),
    advance: (seconds: number) => {
      current += Math.round(seconds * 1000)
    },
    ms: () => current,
  }
}

/**
 * Valid start params: an admin impersonating a regular member.
 *
 * @param overrides - Fields to replace.
 * @returns The params.
 */
export const startParams = (
  overrides: Partial<StartImpersonationParams> = {},
): StartImpersonationParams => ({
  actorId: 'admin-1',
  actorRoles: ['admin'],
  targetUserId: 'user-7',
  targetRoles: ['member'],
  reason: 'Ticket #4821: checkout fails',
  ...overrides,
})

/**
 * Collects audit entries in memory.
 *
 * @returns The collected entries and the sink that fills them.
 */
export const createAuditRecorder = (): {
  entries: ImpersonationAuditEntry[]
  sink: (entry: ImpersonationAuditEntry) => void
} => {
  const entries: ImpersonationAuditEntry[] = []
  return {
    entries,
    sink: (entry) => {
      entries.push(entry)
    },
  }
}
