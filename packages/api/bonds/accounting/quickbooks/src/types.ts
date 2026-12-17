/**
 * Configuration types for the QuickBooks Online accounting provider.
 *
 * @module
 */

import type { QuickBooksAccessTokenSource } from './client.js'

/**
 * Options for `createProvider()`. Everything is optional: without options
 * the provider reads `QUICKBOOKS_ACCESS_TOKEN`, `QUICKBOOKS_REALM_ID` and
 * `QUICKBOOKS_SANDBOX` on each call.
 */
export interface QuickBooksProviderOptions {
  /**
   * The access token, or a function returning the current one — use a
   * function when your app refreshes QuickBooks tokens itself (they expire
   * one hour after issue), e.g. `() => tokenStore.currentAccessToken()`.
   * Takes precedence over `QUICKBOOKS_ACCESS_TOKEN`.
   */
  accessToken?: QuickBooksAccessTokenSource
  /**
   * The company's realm id (digits, returned with the OAuth authorization
   * code). Takes precedence over `QUICKBOOKS_REALM_ID` — pass it to work in
   * a second company.
   */
  realmId?: string
  /**
   * `true` for a sandbox company (`sandbox-quickbooks.api.intuit.com`).
   * Takes precedence over `QUICKBOOKS_SANDBOX`; `QUICKBOOKS_BASE_URL`, when
   * set, wins over both.
   */
  sandbox?: boolean
}
