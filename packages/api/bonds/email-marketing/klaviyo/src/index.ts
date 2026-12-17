/**
 * Klaviyo email-marketing provider for molecule.dev.
 *
 * @see https://developers.klaviyo.com/en/reference/api_overview
 *
 * @example
 * ```typescript
 * import {
 *   addTags,
 *   MarketingContactNotFoundError,
 *   sendEvent,
 *   setProvider,
 *   unsubscribeContact,
 *   upsertContact,
 * } from '@molecule/api-email-marketing'
 * import { provider } from '@molecule/api-email-marketing-klaviyo'
 *
 * // Bond Klaviyo once at startup (reads KLAVIYO_API_KEY and the optional
 * // KLAVIYO_LIST_ID on each call).
 * setProvider(provider)
 *
 * // Sign-up with the newsletter box ticked. Never fail the sign-up itself
 * // because Klaviyo is down.
 * try {
 *   await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     tags: ['signup-2026'],
 *     properties: { external_id: 'user_42', plan: 'free' },
 *   })
 * } catch (error) {
 *   console.error('Newsletter sync failed; retry later', error)
 * }
 *
 * try {
 *   await addTags('ada@example.com', ['customer'])
 * } catch (error) {
 *   if (!(error instanceof MarketingContactNotFoundError)) throw error
 * }
 *
 * // Start a Klaviyo flow. The key makes a retry safe.
 * await sendEvent({
 *   email: 'ada@example.com',
 *   eventName: 'Trial Started',
 *   properties: { plan: 'pro' },
 *   idempotencyKey: 'trial-started-user-42',
 * })
 *
 * await unsubscribeContact('ada@example.com') // stops all email marketing
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Klaviyo REST API with the runtime's
 *   global `fetch`** (`https://a.klaviyo.com/api`, JSON:API, pinned to
 *   revision `2024-10-15`, 15 s timeout, `redirect: 'error'` so the key is
 *   never replayed to another host).
 * - **Configuration is lazy and env-driven**, read on EACH call, never at
 *   import time: `KLAVIYO_API_KEY` (a PRIVATE key, `pk_…`, sent as
 *   `Authorization: Klaviyo-API-Key …`), the optional default list
 *   `KLAVIYO_LIST_ID`, and the optional API root `KLAVIYO_BASE_URL`. A
 *   missing key, or one with spaces or line breaks, throws a tagged config
 *   error (clean 503 / `config.notConfigured`) naming `KLAVIYO_API_KEY`.
 * - **Contacts are Klaviyo profiles, matched by email** (trimmed and
 *   lower-cased); `contact.id` is the Klaviyo profile id. The email is
 *   quoted and escaped in the `equals(email,"…")` filter, and only a profile
 *   with that exact email is ever used.
 * - **Email consent is account-wide in Klaviyo.** `status` is written with
 *   Klaviyo's subscription jobs, which Klaviyo applies a few seconds later:
 *   the contact `upsertContact()` returns shows the status that was asked
 *   for, while a `getContact()` right after may still show the old one.
 * - **`upsertContact()` without `status` subscribes a profile that never had
 *   email consent** — one Klaviyo creates now, or one an event, form or
 *   import created earlier (`NEVER_SUBSCRIBED`). Anyone who subscribed or
 *   unsubscribed before keeps that consent. `'subscribed'` /
 *   `'unsubscribed'` are written as asked; `'pending'` and `'cleaned'` throw
 *   a `TypeError` (Klaviyo sets those itself).
 * - **`listId` is a Klaviyo list ID.** A subscribe adds the profile to
 *   `listId`, else to `KLAVIYO_LIST_ID`, else to no list. If that list uses
 *   double opt-in, Klaviyo emails a confirmation and the profile stays
 *   `NEVER_SUBSCRIBED` (read as `'unsubscribed'`) until it is confirmed —
 *   so a later `upsertContact()` without `status` asks again.
 *   `unsubscribeContact(email)` is account-wide; with `listId` the job names
 *   that list. `getContact(email, listId)` also reads a list-specific
 *   unsubscribe from that list as `'unsubscribed'`.
 * - **Reads:** `'cleaned'` is a hard bounce or invalid address;
 *   `'subscribed'` needs `SUBSCRIBED` consent and no suppression; anything
 *   else (`UNSUBSCRIBED`, `NEVER_SUBSCRIBED`, a user or spam suppression)
 *   is `'unsubscribed'`. `properties` holds every custom property except the
 *   tags property, plus each standard attribute that is set.
 * - **`properties` are Klaviyo profile properties by name.** The standard
 *   attributes `external_id`, `phone_number` (E.164), `organization`,
 *   `title`, `locale`, `image` and `location` (an object) are written as
 *   such; any other key is a custom property (strings, finite numbers,
 *   booleans, Dates as ISO strings, arrays and plain objects). `null`
 *   removes a custom property or clears a standard attribute. `email`,
 *   `first_name`, `last_name`, `id`, `subscriptions`, `properties` and the
 *   tags property are written through the contact's own fields.
 * - **Tags are a list in the custom profile property `tags`**
 *   (`createProvider({ tagsProperty })` picks another). Klaviyo profiles
 *   have no tags of their own; build segments on "Properties about someone
 *   → tags contains …". Tags are written with Klaviyo's atomic
 *   `append` / `unappend`, only the ones that change.
 * - **No accidental profiles:** Klaviyo's jobs and events create a missing
 *   profile, so `unsubscribeContact()`, `deleteContact()`, `addTags()`,
 *   `removeTags()` and `sendEvent()` look the profile up first (one extra
 *   request). `addTags()` and `sendEvent()` reject with
 *   `MarketingContactNotFoundError`; the others resolve.
 * - **`deleteContact()` requests a data-privacy deletion** — Klaviyo erases
 *   the profile and its data from the whole account (GDPR) — and throws a
 *   `TypeError` when given a `listId`.
 * - **`sendEvent()` posts a Klaviyo event** (the metric `eventName`, which
 *   can trigger flows) with primitive `properties` (Dates as ISO strings).
 *   `idempotencyKey` becomes the event's `unique_id`: Klaviyo records the
 *   first event with that id per profile and metric and drops repeats.
 *   Without it a random id is sent.
 * - **Failures throw `KlaviyoApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, Klaviyo's `code`,
 *   `title`, `detail` and error id (`errorId`), `retryAfter` (seconds, on a
 *   429) and `operation`, after reporting the class through
 *   `trackBondFailure`. A 429 means back off for `retryAfter` seconds. Not
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500. Nothing is retried automatically.
 *
 * @module
 */

export * from './browser-guard.js'
export type { KlaviyoRequest, KlaviyoResponse } from './client.js'
export {
  filterString,
  KLAVIYO_DEFAULT_BASE_URL,
  KLAVIYO_REVISION,
  KLAVIYO_TIMEOUT_MS,
  KlaviyoApiError,
  klaviyoRequest,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
