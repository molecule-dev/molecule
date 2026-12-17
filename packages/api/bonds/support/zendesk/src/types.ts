/**
 * Configuration types for the Zendesk support provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface ZendeskSupportProviderOptions {
  /**
   * The Zendesk agent (user id) that admin replies and notes are written as
   * when the call names no `authorId`, and that `closeConversation()`
   * assigns an unassigned ticket to when the call names no `adminId`. When
   * omitted, replies are written as the user the credentials belong to, and
   * closes assign that same user (`GET /users/me.json`).
   */
  adminId?: string
}
