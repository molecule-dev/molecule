/**
 * Database driver failure telemetry.
 * @module
 */
import { trackBondFailure } from '@molecule/api-analytics'

/** Report only the error class. Driver messages may contain SQL or row values. */
export function reportFailure(operation: string, error: unknown): void {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const classification = new Error()
  classification.name =
    typeof code === 'string' && /^(?:[A-Z0-9]{5}|E[A-Z]{2,20})$/.test(code) ? code : 'DatabaseError'
  trackBondFailure({ bond: 'database-postgresql', operation, error: classification })
}

/** Record a rejected driver call while preserving the original error for callers. */
export function onFailure(operation: string): (error: unknown) => never {
  return (error) => {
    reportFailure(operation, error)
    throw error
  }
}
