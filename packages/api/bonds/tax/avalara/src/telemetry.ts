/**
 * Failure telemetry for the AvaTax bond (not exported from the package).
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import type { AvalaraApiError } from './errors.js'

/** The bond name reported to failure telemetry. */
const BOND = 'tax-avalara'

/** A provider operation, as reported to failure telemetry. */
export type AvalaraOperation = 'calculateTax' | 'getRate'

/**
 * Reports a failure class to bond telemetry and hands the error back to be
 * thrown. Only class-stable facts are reported — AvaTax's error code, never
 * its message (which can quote the address), the credentials, or a body.
 * @param operation - The provider operation that failed.
 * @param name - The failure class (e.g. `AvalaraHttp429`, `AvalaraTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (
  operation: AvalaraOperation,
  name: string,
  error: AvalaraApiError,
): AvalaraApiError => {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name },
    ...(error.code === undefined ? {} : { detail: error.code }),
  })
  return error
}
