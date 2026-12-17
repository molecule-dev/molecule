/**
 * Configuration types for the Intercom support provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface IntercomSupportProviderOptions {
  /**
   * The Intercom admin (teammate) id that admin replies and
   * `closeConversation()` act as when the call names none. When omitted,
   * the admin that owns `INTERCOM_ACCESS_TOKEN` (`GET /me`) is used.
   */
  adminId?: string
}
