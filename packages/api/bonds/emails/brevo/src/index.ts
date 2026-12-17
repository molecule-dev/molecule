/**
 * Brevo (formerly Sendinblue) email provider for molecule.dev.
 *
 * @see https://developers.brevo.com/reference/sendtransacemail
 *
 * @remarks
 * - **Zero dependencies — talks to Brevo's REST API v3 with the runtime's global
 *   `fetch`** (`POST https://api.brevo.com/v3/smtp/email`, authenticated with an
 *   `api-key` header), so every app that installs this bond stays
 *   dependency-free; the official `@getbrevo/brevo` SDK is not needed.
 * - **Use the v3 API key (`xkeysib-…`), NOT the SMTP key (`xsmtpsib-…`).** Both
 *   live under Brevo → SMTP & API; the SMTP key only works for SMTP relay and
 *   the REST API answers it with a 401 `unauthorized`.
 * - **Brevo can block API calls from unknown IP addresses.** When "Authorized
 *   IPs" is enabled (Brevo → Security), a send from a new server IP fails with a
 *   401 `unauthorized` until that IP is approved — a deploy to a new host or
 *   region can break sending with a valid key. Approve the server's egress IPs or
 *   turn the restriction off.
 * - **`from` MUST be a sender verified in Brevo or an address on a domain you
 *   authenticated there** (Brevo → Senders, Domains & Dedicated IPs), or the
 *   send is rejected or lands in spam. Read the sender from config (e.g.
 *   `EMAIL_FROM`), never hardcode a placeholder; an empty `from` is refused
 *   before any request with the fix in the message. `Name <address>` strings
 *   are split into Brevo's `{ name, email }` objects automatically.
 * - **Configuration is lazy and env-driven**: `BREVO_API_KEY` (and the optional
 *   `BREVO_BASE_URL` override for brokers / compatible endpoints, default
 *   `https://api.brevo.com/v3`) are read on EACH send — never at import time —
 *   so a key resolved into `process.env` after import (late secrets resolution
 *   via a secrets bond) is honored. If the key is absent at send time,
 *   `sendMail()` throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming `BREVO_API_KEY` — never an opaque Brevo 401.
 * - **Every accepted request is a real send** that spends the account's email
 *   credits; when they run out Brevo answers 402 `not_enough_credits`. This bond
 *   exposes no sandbox mode.
 * - **Attachments** are sent base64-encoded inline as `{ content, name }`. Brevo
 *   derives the MIME type from the file extension (so `contentType` is not sent)
 *   and rejects extensions outside its allow-list, so give every attachment a
 *   real extension (`report.pdf`, not `report`). Buffer / string content only —
 *   a stream attachment throws. Inline images (`cid`) are NOT supported by
 *   Brevo's REST API: a `cid` attachment throws; host the image and use its
 *   https URL in the HTML.
 * - **CR/LF in an address, display name or subject is refused** before any
 *   request (header injection guard); CR/LF inside a display name is collapsed
 *   to a space first.
 * - **API errors surface as `BrevoApiError`** carrying `status` (HTTP) and
 *   `code` (Brevo's error code — `invalid_parameter`, `unauthorized`,
 *   `not_enough_credits`, `permission_denied`, …). They are deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500 instead of echoing Brevo's status to the caller. On success
 *   (`201 Created`) `accepted` echoes every `to` address (Brevo returns no
 *   per-recipient verdict) and `messageId` is the `messageId` from the response
 *   body.
 *
 * @example
 * ```typescript
 * import { setTransport } from '@molecule/api-emails'
 * import { provider } from '@molecule/api-emails-brevo'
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
