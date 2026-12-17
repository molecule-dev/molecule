/**
 * Intercom support provider for molecule.dev.
 *
 * @see https://developers.intercom.com/docs/references/2.11/rest-api/api.intercom.io
 *
 * @example
 * ```typescript
 * import { createConversation, setProvider, upsertContact } from '@molecule/api-support'
 * import {
 *   createIdentityVerificationHash,
 *   provider,
 *   verifyWebhookSignature,
 * } from '@molecule/api-support-intercom'
 *
 * // Bond Intercom once at startup (reads INTERCOM_ACCESS_TOKEN on each call).
 * setProvider(provider)
 *
 * // "Contact support" form, for a signed-in user.
 * const contact = await upsertContact({ externalId: 'user_123', email: 'ada@example.com' })
 * await createConversation({ contactId: contact.id, body: 'I was charged twice.' })
 *
 * // Booting the Messenger for that user: send the hash, never the secret.
 * const userHash = createIdentityVerificationHash('user_123')
 * // → window.Intercom('boot', { app_id, user_id: 'user_123', user_hash: userHash })
 *
 * // Webhook route: verify against the RAW body.
 * // app.post('/webhooks/intercom', express.raw({ type: 'application/json' }), (req, res) => {
 * const valid = verifyWebhookSignature(
 *   '{"type":"notification_event","id":"notif_1","topic":"conversation.user.created"}',
 *   'value of req.headers["x-hub-signature-256"] ?? req.headers["x-hub-signature"]',
 * )
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Intercom REST API v2.11 with the
 *   runtime's global `fetch`** (`https://api.intercom.io`, 15 s timeout,
 *   `Intercom-Version: 2.11` on every call, `redirect: 'error'` so the bearer
 *   token is never replayed to another host), and signs with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `INTERCOM_ACCESS_TOKEN` and the
 *   optional `INTERCOM_BASE_URL` are read on EACH call — never at import
 *   time. A missing token throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming `INTERCOM_ACCESS_TOKEN`. EU / AU-hosted
 *   workspaces must set `INTERCOM_BASE_URL` to `https://api.eu.intercom.io`
 *   / `https://api.au.intercom.io`, or every call fails with 401.
 * - **`upsertContact()` matches on `externalId`** (Intercom's `external_id`,
 *   your user id), else on `email` among contacts of the same role (default
 *   `'user'`). It searches first, creates when nothing matches, and on
 *   Intercom's 409 for a contact search has not indexed yet it updates the
 *   contact the 409 names — so repeated calls never duplicate a user. A lead
 *   (`role: 'lead'`) matched by email alone can still be duplicated within
 *   the few seconds before search indexes it. Custom attributes must be
 *   created in Intercom first (Settings → Data → People), or the write fails
 *   with status 400.
 * - **Ids are Intercom's strings**: contact ids (24 hex characters) and admin
 *   ids are checked to be path-safe; conversation ids must be digits. A
 *   malformed id (an email included, called out by name) throws a
 *   `TypeError` before any request; a well-formed id Intercom does not know
 *   is `null` from the getters and status 404 from the writes.
 * - **`createConversation()` starts an in-app conversation as the contact**
 *   (`POST /conversations`, `from.type: 'contact'`). `subject` is set as the
 *   conversation title with a second call; if that call fails the
 *   conversation is returned without `subject` and the failure goes to
 *   telemetry — never retry, it would open a second conversation.
 * - **Every conversation returned is read with `display_as=plaintext`**:
 *   `messages` holds the first message plus every reply (and the message an
 *   admin attaches to an assignment, open, close or snooze), oldest first,
 *   as plain text. Internal notes and other part types are never included.
 *   Intercom returns at most the 500 most recent parts.
 * - **Writes never throw after they succeed**: if reading the conversation
 *   back fails, the result is what the write reported (without `messages`),
 *   so a retry never posts a reply twice.
 * - **Admin replies and closes act as the default admin** when `authorId` /
 *   `adminId` is omitted: `createProvider({ adminId })`, else the admin that
 *   owns the access token (`GET /me`, looked up once per token). A user reply
 *   without `authorId` is written as the conversation's contact. Notes are
 *   admin-only: `note: true` with `authorType: 'user'` throws a `TypeError`.
 * - **Failures throw `IntercomApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, Intercom's error
 *   `code` (`unauthorized`, `not_found`, `parameter_invalid`, …),
 *   `requestId` and `operation`, after reporting the class through
 *   `trackBondFailure`. A rate limit is status 429: back off and retry. It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500. Nothing is retried automatically.
 * - **`verifyWebhookSignature(rawBody, header, secret?)`** checks
 *   `X-Hub-Signature` (`sha1=<hex>`) or `X-Hub-Signature-256`
 *   (`sha256=<hex>`) — an HMAC of the RAW body with `INTERCOM_CLIENT_SECRET`
 *   — using `timingSafeEqual`. It returns `false` for any bad request and
 *   throws only for server mistakes (no secret, a parsed body). Intercom
 *   signs no timestamp: deduplicate deliveries on the notification `id`.
 * - **`createIdentityVerificationHash(userId, secret?)`** returns the hex
 *   HMAC-SHA256 the Messenger needs as `user_hash` when identity
 *   verification is on, keyed by `INTERCOM_IDENTITY_SECRET`. Hash exactly the
 *   `user_id` the Messenger boots with; send the hash to the browser, never
 *   the secret.
 *
 * @module
 */

export * from './browser-guard.js'
export type { IntercomRequest, IntercomResponse } from './client.js'
export {
  INTERCOM_API_VERSION,
  INTERCOM_DEFAULT_BASE_URL,
  INTERCOM_TIMEOUT_MS,
  IntercomApiError,
  intercomRequest,
} from './client.js'
export * from './identity.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
