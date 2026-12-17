/**
 * Failure telemetry for the TaxJar bond (not exported from the package).
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import type { TaxJarApiError } from './errors.js'

/** The bond name reported to failure telemetry. */
const BOND = 'tax-taxjar'

/** A provider operation, as reported to failure telemetry. */
export type TaxJarOperation = 'calculateTax' | 'getRate'

/**
 * Reports a failure class to bond telemetry and hands the error back to be
 * thrown. Only class-stable facts are reported — TaxJar's error title, never
 * its detail (which can quote the address), the token, or a body.
 * @param operation - The provider operation that failed.
 * @param name - The failure class (e.g. `TaxJarHttp429`, `TaxJarTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (
  operation: TaxJarOperation,
  name: string,
  error: TaxJarApiError,
): TaxJarApiError => {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name },
    ...(error.title === undefined ? {} : { detail: error.title }),
  })
  return error
}
