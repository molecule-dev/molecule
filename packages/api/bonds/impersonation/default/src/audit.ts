/**
 * Audit wiring: an explicit sink, or the bonded `@molecule/api-audit` provider.
 *
 * The provider is read from the `audit` bond category directly instead of
 * importing `@molecule/api-audit`: importing it would register `audit` as a
 * bond every app must wire at startup, and auditing here is optional.
 *
 * @module
 */

import { get as bondGet } from '@molecule/api-bond'

import type { ImpersonationAuditEntry, ImpersonationAuditSink } from './types.js'

/** The bond category `@molecule/api-audit` providers are registered under. */
export const AUDIT_BOND_TYPE = 'audit'

/**
 * The part of an `@molecule/api-audit` provider this package uses.
 */
interface AuditLogger {
  log(entry: ImpersonationAuditEntry): Promise<void>
}

const isAuditLogger = (value: unknown): value is AuditLogger => {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { log?: unknown }).log === 'function'
  )
}

/**
 * Picks where audit entries go for one call.
 *
 * @param option - The provider's `audit` option.
 * @returns The sink to use, or `null` when entries are not recorded.
 */
export const resolveAuditSink = (
  option: ImpersonationAuditSink | false | undefined,
): ImpersonationAuditSink | null => {
  if (option === false) {
    return null
  }
  if (typeof option === 'function') {
    return option
  }
  const bonded = bondGet<unknown>(AUDIT_BOND_TYPE)
  if (!isAuditLogger(bonded)) {
    return null
  }
  return (entry) => bonded.log(entry)
}
