/**
 * Onfido (Entrust) KYC bond for molecule.dev.
 *
 * Implements the {@link KycProvider} contract from `@molecule/api-kyc` with
 * the Onfido REST API v3.6 (global `fetch`, no Onfido SDK). Each
 * `createVerificationSession` call creates an Onfido applicant, then:
 *
 * - **With `ONFIDO_WORKFLOW_ID` set (recommended):** an Onfido Studio
 *   workflow run. `session.url` is the run's hosted link and `expiresAt` its
 *   expiry; `returnUrl` is where Onfido sends the user when the run completes
 *   or the link expires. The workflow decides which checks run — `type` is
 *   recorded on the run for correlation.
 * - **Without it:** a classic check with the reports for `type` (see
 *   `ONFIDO_DEFAULT_REPORT_NAMES`). `session.url` is Onfido's applicant form
 *   (`form_uri`) when Onfido returns one, otherwise `null`.
 *
 * Session ids look like `workflow_run:<onfido id>` or `check:<onfido id>`.
 * Store them exactly as returned: status lookups need the prefix, and webhook
 * events report the same id (`parseOnfidoSessionId` gives the raw Onfido id).
 * `cancelVerificationSession` cannot cancel an open session — Onfido has no
 * cancel API — so it throws `OnfidoCancelUnsupportedError` unless the session
 * already ended as `canceled`.
 *
 * Webhooks: in the Onfido dashboard, subscribe an endpoint to
 * `workflow_run.completed` (add `check.completed` and `check.withdrawn` for
 * classic checks), set `ONFIDO_WEBHOOK_TOKEN` to its token, and pass the RAW
 * body plus headers to `processWebhook`. It verifies `X-SHA2-Signature`
 * (HMAC-SHA256 of the raw body). A thrown `OnfidoWebhookError` whose `reason`
 * is `unsupported_event` is a genuine Onfido event with no decision — answer
 * 2xx; answer 4xx for every other refusal.
 *
 * ## Setup
 *
 * 1. Set `ONFIDO_API_TOKEN` (and `ONFIDO_REGION` = `us` or `ca` when the
 *    Onfido account is not in the EU) in the API environment.
 * 2. Publish an Onfido Studio workflow and set `ONFIDO_WORKFLOW_ID`.
 * 3. Add the webhook endpoint above and set `ONFIDO_WEBHOOK_TOKEN`.
 * 4. Bond at startup: `setProvider(provider)`.
 *
 * @example
 * ```typescript
 * import { createVerificationSession, processWebhook, setProvider } from '@molecule/api-kyc'
 * import { OnfidoWebhookError, provider } from '@molecule/api-kyc-onfido'
 *
 * setProvider(provider)
 *
 * // Start a verification: store session.sessionId on the user with status
 * // 'pending', then redirect the user to session.url.
 * const session = await createVerificationSession({
 *   userId: 'user-123',
 *   type: 'document',
 *   returnUrl: 'https://app.example.com/verify/done',
 * })
 * console.log(session.sessionId, session.url)
 *
 * // Webhook route: pass the raw body and the headers exactly as received.
 * const rawBody = '{"payload":{"resource_type":"workflow_run","action":"workflow_run.completed","object":{"id":"run-1"}}}'
 * const headers = { 'x-sha2-signature': 'hex HMAC-SHA256 digest from Onfido' }
 * try {
 *   const event = await processWebhook(headers, rawBody)
 *   // Update YOUR stored KYC state for event.sessionId from event.type.
 *   console.log(event.type, event.sessionId, event.userId)
 * } catch (error) {
 *   const httpStatus =
 *     error instanceof OnfidoWebhookError && error.reason === 'unsupported_event' ? 200 : 400
 *   console.log(httpStatus)
 * }
 * ```
 *
 * @remarks
 * - **Region:** an API token works only on its account's regional host
 *   (`https://api.eu.onfido.com/v3.6` by default; `ONFIDO_REGION=us|ca`).
 *   A 401 `authorization_error` from a valid token usually means the wrong
 *   region. `ONFIDO_BASE_URL` overrides the host and must include `/v3.6`.
 *   Sandbox egress needs `api.eu.onfido.com`, `api.us.onfido.com` or
 *   `api.ca.onfido.com`.
 * - **Applicant data:** no name is sent by default (a Studio workflow
 *   collects it). Pass `createProvider({ applicantDetails })` to send real
 *   names, email or date of birth — never placeholders, which fail Onfido's
 *   document data comparison.
 * - **Statuses:** a workflow run in `review` (manual review) or
 *   `awaiting_client_input` reads as `processing`; `declined` and `error`
 *   read as `requires_input` (start a NEW session); `abandoned` reads as
 *   `canceled`. A classic check reads `verified` only when `complete` with
 *   result `clear`; `consider` reads as `requires_input`.
 * - **Metadata** travels as Onfido tags (`key:value`, at most 28 entries,
 *   each tag 128 characters max, keys without `:`) and comes back on
 *   webhook events; it is visible in the Onfido dashboard, so keep it free
 *   of secrets.
 * - **Webhooks carry no timestamp** and may repeat: make processing
 *   idempotent per `sessionId` + `type`. `check.*` events and
 *   `workflow_run.completed` events without an embedded resource trigger one
 *   `GET` to Onfido, so `ONFIDO_API_TOKEN` is needed in the webhook route too.
 * - Onfido HTTP errors throw `OnfidoApiError` (`status`, `code`, `body`) and
 *   network/timeouts throw `OnfidoRequestError`; neither carries
 *   `statusCode`, so the API answers 500 instead of echoing Onfido's status.
 *   Both are reported to `bond.failure` telemetry. Missing `ONFIDO_API_TOKEN`
 *   / `ONFIDO_WEBHOOK_TOKEN` throws a tagged `config.notConfigured` (503).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './config.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './session-id.js'
export * from './signature.js'
export * from './types.js'
