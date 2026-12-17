/**
 * Zendesk support provider for molecule.dev.
 *
 * Contacts are Zendesk users and conversations are Zendesk tickets: a
 * ticket's public comments are its messages, and internal notes are private
 * comments.
 *
 * @see https://developer.zendesk.com/api-reference/
 *
 * @example
 * ```typescript
 * import { createConversation, setProvider, upsertContact } from '@molecule/api-support'
 * import { provider, verifyWebhookSignature } from '@molecule/api-support-zendesk'
 *
 * // Bond Zendesk once at startup (reads ZENDESK_* settings on each call).
 * setProvider(provider)
 *
 * // "Contact support" form, for a signed-in user.
 * const contact = await upsertContact({ externalId: 'user_123', email: 'ada@example.com' })
 * await createConversation({ contactId: contact.id, subject: 'Billing', body: 'I was charged twice.' })
 *
 * // Webhook route: verify against the RAW body and both signature headers.
 * // app.post('/webhooks/zendesk', express.raw({ type: 'application/json' }), (req, res) => {
 * const valid = verifyWebhookSignature(
 *   '{"type":"zen:event-type:ticket.created","detail":{"id":"35436"}}',
 *   'value of req.headers["x-zendesk-webhook-signature"]',
 *   'value of req.headers["x-zendesk-webhook-signature-timestamp"]',
 * )
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Zendesk Support REST API v2 with the
 *   runtime's global `fetch`** (`https://<ZENDESK_SUBDOMAIN>.zendesk.com/api/v2`,
 *   15 s timeout, `redirect: 'error'` so the credentials are never replayed to
 *   another host), and signs with `node:crypto`.
 * - **Configuration is lazy and env-driven**, read on EACH call — never at
 *   import time. Authentication is HTTP Basic with `ZENDESK_EMAIL` +
 *   `ZENDESK_API_TOKEN` (`<email>/token:<token>`), or an OAuth bearer token
 *   when `ZENDESK_ACCESS_TOKEN` is set. A missing setting throws a tagged
 *   config error (clean 503 / `config.notConfigured`) naming it.
 * - **`ZENDESK_SUBDOMAIN` is ONLY the subdomain** (`acme` for
 *   `https://acme.zendesk.com`): one DNS label, checked on every call, so a
 *   value such as `evil.example#` can never send the credentials to another
 *   host. A full host or URL throws a config error that names the label to
 *   set. `ZENDESK_BASE_URL` replaces the whole base and must end in `/api/v2`.
 * - **`upsertContact()` is one call** (`POST /users/create_or_update.json`):
 *   Zendesk matches an existing user on `externalId` (case-insensitive) or
 *   `email`. Zendesk needs a name to CREATE a user, so input without `name`
 *   creates the user with the email (else the external id) as its name; an
 *   existing user's name is never replaced. `customAttributes` are Zendesk
 *   user fields — create them first (Admin Center → People → Configuration
 *   → User fields). Zendesk has no leads: `role` is accepted but never
 *   written (so an agent's role is never changed), and end users read back as
 *   `role: 'user'`. A deleted user is `null` from `getContact()`.
 * - **Ids are Zendesk's numeric ids as strings** (`'35436'`). A malformed id
 *   (an email included, called out by name) throws a `TypeError` before any
 *   request; a well-formed id Zendesk does not know is `null` from the
 *   getters and status 404 from the writes.
 * - **`createConversation()` opens a ticket as the contact** (requester and
 *   submitter, so the first public comment is theirs).
 * - **Every conversation with `messages` is read back from the ticket and
 *   its 500 most recent comments**, oldest first, as plain text
 *   (`plain_body`). Only public comments are included — internal notes never
 *   are. End users are `'user'`, agents and admins `'admin'`, and Zendesk's
 *   system user and Answer Bot `'bot'`. Status: `new` / `open` → `'open'`,
 *   `pending` / `hold` → `'snoozed'`, `solved` / `closed` → `'closed'`.
 * - **Writes never throw after they succeed**: if reading the conversation
 *   back fails, the result is what the write reported (without `messages`),
 *   so a retry never posts a reply twice.
 * - **Replies are `PUT /tickets/{id}.json` comments**: an admin reply without
 *   `authorId` is written as `createProvider({ adminId })`, else as the user
 *   the credentials belong to; a user reply without `authorId` is written as
 *   the ticket's requester. Notes are admin-only: `note: true` with
 *   `authorType: 'user'` throws a `TypeError`. A closed ticket rejects
 *   replies with status 422.
 * - **`closeConversation()` sets the ticket to `solved`.** Zendesk only
 *   solves an assigned ticket, so an unassigned one is assigned to `adminId`
 *   (else `createProvider({ adminId })`, else the credentials' agent via
 *   `GET /users/me.json`) in the same update. An already solved or closed
 *   ticket is returned unchanged.
 * - **Failures throw `ZendeskApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, Zendesk's error
 *   `code` (`RecordNotFound`, `RecordInvalid`, `Forbidden`, …), `requestId`,
 *   `retryAfter` (seconds, on a 429 rate limit) and `operation`, after
 *   reporting the class through `trackBondFailure`. It is deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500. Nothing is retried automatically.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, timestampHeader, secret?)`**
 *   checks `X-Zendesk-Webhook-Signature` — `base64(HMAC-SHA256(secret,
 *   timestamp + rawBody))` with `ZENDESK_WEBHOOK_SECRET` — using
 *   `timingSafeEqual`, and refuses a timestamp more than 5 minutes from now.
 *   It returns `false` for any bad request and throws only for server
 *   mistakes (no secret, a parsed body). Zendesk's "Test webhook" button
 *   signs with the static secret `dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==`
 *   until the webhook is created. Deduplicate deliveries on
 *   `X-Zendesk-Webhook-Invocation-Id`.
 *
 * @module
 */

export * from './browser-guard.js'
export type { ZendeskRequest, ZendeskResponse } from './client.js'
export {
  ZENDESK_SUBDOMAIN_PATTERN,
  ZENDESK_TIMEOUT_MS,
  ZendeskApiError,
  zendeskRequest,
} from './client.js'
export { ZENDESK_COMMENT_PAGE_LIMIT } from './conversations.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
