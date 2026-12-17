/**
 * Postmark email provider for molecule.dev.
 *
 * @see https://postmarkapp.com/developer/api/email-api
 *
 * @remarks
 * - **Zero dependencies — talks to Postmark's REST API with the runtime's global
 *   `fetch`** (`POST https://api.postmarkapp.com/email`, authenticated with the
 *   `X-Postmark-Server-Token` header), so every app that installs this bond stays
 *   dependency-free; the official `postmark` SDK can be swapped in later without
 *   changing the bond's interface.
 * - **`POSTMARK_SERVER_TOKEN` is the SERVER API token** (Postmark → Servers →
 *   your server → API Tokens), NOT the account token: the account token is
 *   refused with a 401 (`ErrorCode` 10). To exercise the send path without
 *   delivering anything, set the token to the literal value `POSTMARK_API_TEST` —
 *   Postmark validates the request and drops the email.
 * - **`from` MUST be a Sender Signature or on a domain you CONFIRMED in
 *   Postmark** (Postmark → Sender Signatures), or the API rejects the send with
 *   a 422. While the Postmark account is still pending approval, every recipient
 *   must also share the `from` address's domain (`ErrorCode` 412). Read the
 *   sender from config (e.g. `EMAIL_FROM`), never hardcode a placeholder; a
 *   message with an empty `from` throws before any request is made.
 * - **Configuration is lazy and env-driven**: `POSTMARK_SERVER_TOKEN`, the
 *   optional `POSTMARK_MESSAGE_STREAM`, and the optional `POSTMARK_BASE_URL`
 *   override (for brokers / compatible endpoints) are read on EACH send — never
 *   at import time — so a value resolved into `process.env` after import (late
 *   secrets resolution via a secrets bond) is honored. If the token is absent at
 *   send time, `sendMail()` throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming `POSTMARK_SERVER_TOKEN` — never an opaque
 *   Postmark 401.
 * - **Message streams**: with `POSTMARK_MESSAGE_STREAM` unset Postmark sends
 *   through the server's default transactional stream (`outbound`). Set it to
 *   another stream's ID only when that stream exists on the SAME server as the
 *   token — an unknown ID is a 422 (`ErrorCode` 1235) on every send. Keep
 *   account emails (verification, password reset) on a transactional stream;
 *   broadcast streams are for bulk mail.
 * - **Recipients are sent as comma-separated strings** (`To`, `Cc`, `Bcc`), at
 *   most **50 across all three combined**. Display names with a comma or other
 *   address syntax are quoted for you. An address Postmark has deactivated (a
 *   hard bounce, a spam complaint or a manual suppression) is refused with a 422
 *   (`ErrorCode` 406).
 * - **Attachments** are sent base64-encoded inline; Postmark caps the whole
 *   message at **10 MB after encoding** and refuses executable file types
 *   (`exe`, `bat`, `msi`, … — `ErrorCode` 411). Buffer / string content only — a
 *   stream attachment throws. Every attachment is sent with a `ContentType`:
 *   the attachment's own `contentType`, or `application/octet-stream` when it
 *   names none. A `cid` becomes Postmark's `ContentID` (`cid:<cid>`) for inline
 *   images (`<img src="cid:...">`).
 * - **API errors surface as `PostmarkApiError`** carrying `status` (HTTP) and
 *   `code` (Postmark's numeric `ErrorCode` — 10 bad token, 300 invalid request,
 *   406 inactive recipient, 1235 unknown stream, …). They are deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500 instead of echoing Postmark's status to the caller. On success
 *   `accepted` echoes every `to` recipient (Postmark returns no per-recipient
 *   verdict) and `messageId` is the `MessageID` from the response body.
 *
 * @example
 * ```typescript
 * import { setTransport } from '@molecule/api-emails'
 * import { provider } from '@molecule/api-emails-postmark'
 *
 * setTransport(provider)
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './sendMail.js'
export * from './transport.js'
export * from './types.js'
