/**
 * Avalara AvaTax provider implementation.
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

import { AVALARA_TIMEOUT_MS, fetchAvalaraRate, fetchAvalaraTransaction } from './client.js'
import {
  AVALARA_DEFAULT_CUSTOMER_CODE,
  AVALARA_DEFAULT_SHIPPING_TAX_CODE,
  AVALARA_MAX_CUSTOMER_CODE_LENGTH,
  AVALARA_MAX_TAX_CODE_LENGTH,
  toAvalaraRateRequest,
  toAvalaraTransactionRequest,
} from './mapping.js'
import type { AvalaraProviderOptions } from './types.js'
import { checkAvalaraCode, resolveTimeout } from './util.js'

/**
 * Creates an AvaTax provider with its own settings. The exported `provider`
 * is `createProvider()` with the defaults; call this for a different timeout,
 * shipping tax code or customer code.
 *
 * Each call checks its input with the core's checks, then AvaTax's own rules,
 * before any request, and reads `AVALARA_ACCOUNT_ID`, `AVALARA_LICENSE_KEY`,
 * `AVALARA_COMPANY_CODE`, `AVALARA_SANDBOX` and `AVALARA_BASE_URL` from the
 * environment as it runs. Calculations are dated today (UTC).
 *
 * @param options - Request and transaction settings.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When `timeoutMs` is not a positive number, or a code is longer than AvaTax allows.
 * @throws {TypeError} When `shippingTaxCode` or `customerCode` is blank.
 */
export const createProvider = (options: AvalaraProviderOptions = {}): TaxProvider => {
  const timeoutMs = resolveTimeout(options.timeoutMs, AVALARA_TIMEOUT_MS)
  const shippingTaxCode = checkAvalaraCode(
    options.shippingTaxCode ?? AVALARA_DEFAULT_SHIPPING_TAX_CODE,
    AVALARA_MAX_TAX_CODE_LENGTH,
    'shippingTaxCode',
  )
  const customerCode = checkAvalaraCode(
    options.customerCode ?? AVALARA_DEFAULT_CUSTOMER_CODE,
    AVALARA_MAX_CUSTOMER_CODE_LENGTH,
    'customerCode',
  )
  return {
    name: 'avalara',

    async calculateTax(input: TaxCalculationInput): Promise<TaxCalculationResult> {
      assertTaxCalculationInput(input)
      const date = new Date().toISOString().slice(0, 10)
      return fetchAvalaraTransaction(
        toAvalaraTransactionRequest(input, { date, customerCode, shippingTaxCode }),
        { timeoutMs },
      )
    },

    async getRate(address: TaxRateAddress): Promise<TaxRateResult> {
      assertTaxRateAddress(address)
      return fetchAvalaraRate(toAvalaraRateRequest(address), { timeoutMs })
    },
  }
}

/** The default AvaTax provider (10 s timeout), ready for `setProvider()`. */
export const provider: TaxProvider = createProvider()
