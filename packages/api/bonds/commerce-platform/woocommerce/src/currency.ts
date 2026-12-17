/**
 * The store's currency. WooCommerce product prices carry no currency, so it
 * is read from `GET /data/currencies/current` and cached in memory.
 *
 * @see https://woocommerce.github.io/woocommerce-rest-api-docs/#retrieve-current-currency
 *
 * @module
 */

import { wooGet } from './client.js'
import { resolveConfig } from './config.js'
import { invalidResponse, isRecord } from './errors.js'

/** How long the store currency is cached before it is read again, in milliseconds. */
export const WOOCOMMERCE_CURRENCY_CACHE_MS = 10 * 60 * 1000

/** An ISO 4217 currency code. */
export const CURRENCY_CODE = /^[A-Z]{3}$/

/** A cached currency, keyed by the API root and consumer key it was read with. */
interface CachedCurrency {
  key: string
  code: string
  expiresAt: number
}

let cached: CachedCurrency | undefined
let pending: { key: string; promise: Promise<string> } | undefined

/**
 * Forgets the cached store currency. For tests, and for a process whose store
 * just changed its currency and must not wait for the cache to expire.
 */
export const resetWooCommerceCurrencyCache = (): void => {
  cached = undefined
  pending = undefined
}

/**
 * Reads the currency once from WooCommerce.
 * @param operation - The provider operation that needs it.
 * @returns The ISO 4217 code.
 * @throws {WooCommerceApiError} When WooCommerce gave no usable answer.
 */
const fetchCurrency = async (operation: string): Promise<string> => {
  const { data } = await wooGet({ operation, path: '/data/currencies/current' })
  const code = isRecord(data) ? data.code : undefined
  if (typeof code !== 'string' || !CURRENCY_CODE.test(code)) {
    throw invalidResponse(operation, 'data/currencies/current has no ISO 4217 code')
  }
  return code
}

/**
 * Resolves the store's currency, from the cache when it is fresh. Concurrent
 * calls share one request.
 * @param operation - The provider operation that needs it.
 * @returns The ISO 4217 code (e.g. `'USD'`).
 * @throws {Error} A tagged config error when the configuration is missing or invalid.
 * @throws {WooCommerceApiError} When WooCommerce gave no usable answer.
 */
export const storeCurrency = async (operation: string): Promise<string> => {
  const config = resolveConfig()
  const key = `${config.apiRoot}\n${config.consumerKey}`
  if (cached?.key === key && Date.now() < cached.expiresAt) return cached.code

  if (pending?.key !== key) {
    const started: Promise<string> = fetchCurrency(operation).then(
      (code) => {
        if (pending?.promise === started) {
          cached = { key, code, expiresAt: Date.now() + WOOCOMMERCE_CURRENCY_CACHE_MS }
          pending = undefined
        }
        return code
      },
      (error: unknown) => {
        if (pending?.promise === started) pending = undefined
        throw error
      },
    )
    pending = { key, promise: started }
  }
  return pending.promise
}
