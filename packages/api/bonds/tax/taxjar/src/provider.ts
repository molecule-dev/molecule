/**
 * TaxJar provider implementation.
 *
 * @module
 */

import type {
  TaxCalculationInput,
  TaxCalculationResult,
  TaxProvider,
  TaxRateAddress,
  TaxRateResult,
} from '@molecule/api-tax'
import { assertTaxCalculationInput, assertTaxRateAddress } from '@molecule/api-tax'

import { fetchTaxJarRate, fetchTaxJarTax, TAXJAR_TIMEOUT_MS } from './client.js'
import { toTaxJarRateRequest, toTaxJarTaxesRequest } from './mapping.js'
import type { TaxJarProviderOptions } from './types.js'
import { resolveTimeout } from './util.js'

/**
 * Creates a TaxJar provider with its own settings. The exported `provider`
 * is `createProvider()` with the defaults; call this for a different timeout.
 *
 * Each call checks its input with the core's checks, then TaxJar's own rules,
 * before any request, and reads `TAXJAR_API_KEY`, `TAXJAR_SANDBOX` and
 * `TAXJAR_BASE_URL` from the environment as it runs.
 *
 * @param options - Request settings.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When `timeoutMs` is not a positive number.
 */
export const createProvider = (options: TaxJarProviderOptions = {}): TaxProvider => {
  const timeoutMs = resolveTimeout(options.timeoutMs, TAXJAR_TIMEOUT_MS)
  return {
    name: 'taxjar',

    async calculateTax(input: TaxCalculationInput): Promise<TaxCalculationResult> {
      assertTaxCalculationInput(input)
      return fetchTaxJarTax(toTaxJarTaxesRequest(input), { timeoutMs })
    },

    async getRate(address: TaxRateAddress): Promise<TaxRateResult> {
      assertTaxRateAddress(address)
      return fetchTaxJarRate(toTaxJarRateRequest(address), { timeoutMs })
    },
  }
}

/** The default TaxJar provider (10 s timeout), ready for `setProvider()`. */
export const provider: TaxProvider = createProvider()
