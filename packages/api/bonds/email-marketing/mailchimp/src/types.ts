/**
 * Configuration types for the Mailchimp email-marketing provider.
 *
 * @module
 */

/**
 * How `deleteContact()` removes an audience member.
 *
 * - `'archive'` — Mailchimp's DELETE: the member leaves the audience but
 *   can be added again later.
 * - `'permanent'` — Mailchimp's `delete-permanent`: erases the member's
 *   personal data (GDPR erasure). Mailchimp then refuses to re-import that
 *   email through the API.
 */
export type MailchimpDeleteMode = 'archive' | 'permanent'

/** Options for `createProvider()`. */
export interface MailchimpEmailMarketingOptions {
  /** How `deleteContact()` removes a member. Default `'archive'`. */
  deleteMode?: MailchimpDeleteMode
}
