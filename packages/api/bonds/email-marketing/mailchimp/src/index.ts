/**
 * Mailchimp email-marketing provider for molecule.dev.
 *
 * @see https://mailchimp.com/developer/marketing/api/list-members/
 *
 * @example
 * ```typescript
 * import {
 *   addTags,
 *   MarketingContactNotFoundError,
 *   setProvider,
 *   unsubscribeContact,
 *   upsertContact,
 * } from '@molecule/api-email-marketing'
 * import { provider } from '@molecule/api-email-marketing-mailchimp'
 *
 * // Bond Mailchimp once at startup (reads MAILCHIMP_API_KEY and
 * // MAILCHIMP_LIST_ID on each call).
 * setProvider(provider)
 *
 * // Sign-up with the newsletter box ticked. Never fail the sign-up itself
 * // because Mailchimp is down.
 * try {
 *   await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     tags: ['signup-2026'],
 *     properties: { PLAN: 'free' }, // a merge tag that exists in the audience
 *   })
 * } catch (error) {
 *   console.error('Newsletter sync failed; retry later', error)
 * }
 *
 * // A user who unsubscribed and now asks to rejoin: 'pending' makes
 * // Mailchimp send its confirmation email, so they opt in again themselves.
 * await upsertContact({ email: 'ada@example.com', status: 'pending' })
 *
 * try {
 *   await addTags('ada@example.com', ['customer'])
 * } catch (error) {
 *   if (!(error instanceof MarketingContactNotFoundError)) throw error
 * }
 *
 * await unsubscribeContact('ada@example.com')
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Mailchimp Marketing API v3 with the
 *   runtime's global `fetch`** (15 s timeout, `redirect: 'error'` so the key
 *   is never replayed to another host) and hashes emails with `node:crypto`.
 * - **Configuration is lazy and env-driven**, read on EACH call, never at
 *   import time: `MAILCHIMP_API_KEY` (HTTP Basic `anystring:<key>`), the
 *   default audience `MAILCHIMP_LIST_ID`, and the optional API root
 *   `MAILCHIMP_BASE_URL`. The API host comes from the key's datacenter
 *   suffix (`…-us21` → `https://us21.api.mailchimp.com/3.0`); a missing key
 *   or audience, or a key without that suffix, throws a tagged config error
 *   (clean 503 / `config.notConfigured`) naming the variable.
 * - **`listId` is a Mailchimp Audience ID** (Audience → Settings → Audience
 *   name and defaults), not the audience name; omit it to use
 *   `MAILCHIMP_LIST_ID`. A wrong id never fails silently: when Mailchimp
 *   answers 404 the bond checks the audience once, and a missing audience
 *   throws `MailchimpApiError` naming `MAILCHIMP_LIST_ID`.
 * - **Members are addressed by the MD5 hash of the lower-cased email.**
 *   Emails are trimmed and lower-cased; `contact.id` is that hash.
 * - **`upsertContact()` is `PUT /lists/{id}/members/{hash}`** with
 *   `status_if_new` (`'subscribed'` unless `status` is given) and
 *   `skip_merge_validation=true`, so an audience field marked required in
 *   Mailchimp never fails a sign-up. `firstName` / `lastName` are the
 *   `FNAME` / `LNAME` merge fields; `properties` are other merge tags
 *   (`PLAN`, `BIRTHDAY`), and `null` clears one. `tags` are added through
 *   the tags endpoint after the write.
 * - **To bring back someone who unsubscribed (or bounced), write
 *   `status: 'pending'`**: Mailchimp emails them a confirmation and may
 *   refuse a direct `'subscribed'` with a 400. An email erased with
 *   `deleteMode: 'permanent'` cannot be added again through the API.
 * - **Reads:** `getContact()` returns `null` for a missing or archived
 *   member. Mailchimp's `transactional` members (never opted in) read as
 *   `'unsubscribed'`. Every tag is returned (more than 50 are paged through
 *   the tags endpoint). `properties` holds every merge field except
 *   `FNAME` / `LNAME`; unset fields are `''`.
 * - **`deleteContact()` archives** the member (it leaves the audience and
 *   can be added again). `createProvider({ deleteMode: 'permanent' })`
 *   erases its personal data instead (GDPR).
 * - **`sendEvent()` posts a member event** to the `MAILCHIMP_LIST_ID`
 *   audience, which can start a Customer Journey. The name must be 2–30
 *   characters; property values are sent as text (numbers, booleans and
 *   Dates converted). Mailchimp has no idempotency key: `idempotencyKey`
 *   is not sent, so a retried event can be recorded twice.
 * - **Failures throw `MailchimpApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, Mailchimp's `title`,
 *   `detail` and `instance`, and `operation`, after reporting the class
 *   through `trackBondFailure`. Mailchimp processes at most 10 requests at
 *   once per user: a 429 means back off and retry. Not tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500. Nothing is
 *   retried automatically.
 *
 * @module
 */

export * from './browser-guard.js'
export type { MailchimpRequest, MailchimpResponse } from './client.js'
export {
  MAILCHIMP_TIMEOUT_MS,
  MailchimpApiError,
  mailchimpRequest,
  subscriberHash,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
