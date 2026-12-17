/**
 * Configuration types for the Xero accounting provider.
 *
 * @module
 */

import type { XeroAccessTokenSource } from './client.js'

/**
 * Options for `createProvider()`. Everything is optional: without options
 * the provider reads `XERO_ACCESS_TOKEN` and `XERO_TENANT_ID` on each call.
 */
export interface XeroProviderOptions {
  /**
   * The access token, or a function returning the current one — use a
   * function when your app refreshes Xero tokens itself (they expire 30
   * minutes after issue), e.g. `() => tokenStore.currentAccessToken()`.
   * Takes precedence over `XERO_ACCESS_TOKEN`.
   */
  accessToken?: XeroAccessTokenSource
  /**
   * The organisation's tenant id (a GUID from `GET
   * https://api.xero.com/connections`). Takes precedence over
   * `XERO_TENANT_ID` — pass it to work in a second organisation.
   */
  tenantId?: string
}
