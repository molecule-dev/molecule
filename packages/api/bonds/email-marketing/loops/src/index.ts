/**
 * Loops email-marketing provider for molecule.dev.
 *
 * @see https://loops.so/docs/api-reference/intro
 *
 * @example
 * ```typescript
 * import {
 *   addTags,
 *   sendEvent,
 *   setProvider,
 *   unsubscribeContact,
 *   upsertContact,
 * } from '@molecule/api-email-marketing'
 * import { provider } from '@molecule/api-email-marketing-loops'
 *
 * // Bond Loops once at startup (reads LOOPS_API_KEY on each call).
 * setProvider(provider)
 *
 * // Sign-up with the newsletter box ticked. Create `planName` (String) and
 * // `betaTester` (Boolean) as contact properties in Loops first.
 * try {
 *   await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     tags: ['betaTester'],
 *     properties: { planName: 'free', userId: 'user_42' },
 *   })
 * } catch (error) {
 *   console.error('Newsletter sync failed; retry later', error)
 * }
 *
 * // Join a mailing list (its id is under Loops → Settings → Lists).
 * await upsertContact({ email: 'ada@example.com' }, 'cm06f5v0e45nf0ml5754o9cix')
 *
 * // Trigger a Loops workflow. The key makes a retry safe for 24 hours.
 * await sendEvent({
 *   email: 'ada@example.com',
 *   eventName: 'trialStarted',
 *   properties: { plan: 'pro' },
 *   idempotencyKey: 'trial-started-user-42',
 * })
 *
 * await addTags('ada@example.com', ['customer'])
 * await unsubscribeContact('ada@example.com') // stops all campaign + workflow email
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Loops REST API v1 with the runtime's
 *   global `fetch`** (`https://app.loops.so/api/v1`, 15 s timeout,
 *   `redirect: 'error'` so the key is never replayed to another host). Loops
 *   refuses browser requests (no CORS): server only.
 * - **Configuration is lazy and env-driven**: `LOOPS_API_KEY` (sent as
 *   `Authorization: Bearer …`) and the optional API root `LOOPS_BASE_URL`
 *   are read on EACH call — never at import time. A missing key throws a
 *   tagged config-missing error (clean 503 / `config.notConfigured`) naming
 *   `LOOPS_API_KEY`. Loops has no test mode: use a separate Loops team.
 * - **Contacts are audience-wide; `listId` is a Loops mailing list id.**
 *   Without `listId`, `status` is the contact's `subscribed` flag (all
 *   campaign and workflow email). With it, `upsertContact()` adds the
 *   contact to that list (`status: 'unsubscribed'` removes it), and
 *   `getContact()` reports `'subscribed'` only while the contact is on the
 *   list and subscribed. Loops keeps no history of a contact leaving a list,
 *   so pass `listId` to `upsertContact()` only when the user asked to join
 *   it, never on every profile sync.
 * - **`status` writes `'subscribed'` or `'unsubscribed'` only.** Loops sets
 *   `'pending'` itself (double opt-in forms) and stops sending to bounced
 *   addresses; writing either throws a `TypeError`.
 * - **Tags are boolean contact properties** (`addTags(email, ['betaTester'])`
 *   writes `betaTester: true`, `removeTags()` writes `false`). Create each
 *   one in Loops (Audience → a column header → Add property, type
 *   Boolean) before using it. On read, `tags` lists every custom property
 *   that is `true`.
 * - **`properties` are Loops contact properties by API name** (`planName`,
 *   `userGroup`, `userId`, `source`), created in Loops first. Values must
 *   be strings, finite numbers, booleans or Dates (sent as ISO strings).
 *   The Loops API cannot clear a property: `null` throws a `TypeError`
 *   (send `''` for a text property). `email`, `firstName`, `lastName`,
 *   `subscribed`, `mailingLists`, `id` and `optInStatus` are written through
 *   the contact's own fields, never `properties`. Sending `userId` with an
 *   email links them; Loops matches a contact by either one.
 * - **No accidental contacts:** Loops' update and event endpoints create a
 *   missing contact, so `unsubscribeContact()`, `deleteContact()`,
 *   `addTags()`, `removeTags()` and `sendEvent()` look the contact up first
 *   (one extra request). `addTags()` and `sendEvent()` reject with
 *   `MarketingContactNotFoundError`; the others resolve.
 * - **`deleteContact()` deletes the contact from the whole audience** and
 *   throws a `TypeError` when given a `listId`; use
 *   `unsubscribeContact(email, listId)` to leave one list.
 * - **`sendEvent()` posts to `/events/send`** with `eventProperties`.
 *   `idempotencyKey` (up to 100 characters) is sent as the
 *   `Idempotency-Key` header: Loops drops a repeat within 24 hours and the
 *   repeat resolves. Create the event's properties in Loops first.
 * - **Emails are trimmed and lower-cased** before every request.
 * - **Failures throw `LoopsApiError`** — non-2xx, network failure, timeout,
 *   or an unreadable body — carrying `status`, Loops' `loopsMessage` and
 *   `operation`, after reporting the class through `trackBondFailure`.
 *   Loops allows 10 requests per second per team: a 429 means back off and
 *   retry. Not tagged with `statusCode` / `errorKey`, so the API middleware
 *   returns its generic 500. Nothing is retried automatically.
 *
 * @module
 */

export * from './browser-guard.js'
export type { LoopsRequest, LoopsResponse } from './client.js'
export { LOOPS_DEFAULT_BASE_URL, LOOPS_TIMEOUT_MS, LoopsApiError, loopsRequest } from './client.js'
export * from './provider.js'
export * from './secrets.js'
