/**
 * Persona KYC bond for molecule.dev (server-side).
 *
 * Implements the `@molecule/api-kyc` provider contract with Persona's
 * Inquiries REST API (`https://withpersona.com/api/v1`, `Persona-Version:
 * 2023-01-05`) over global `fetch` — no Persona SDK. One verification session
 * is one Persona inquiry: `sessionId` is the inquiry id (`inq_…`) and
 * `session.url` is Persona's hosted flow
 * (`https://inquiry.withpersona.com/verify?inquiry-id=…`). Set
 * `PERSONA_API_KEY`, `PERSONA_TEMPLATE_ID` and `PERSONA_WEBHOOK_SECRET` in the
 * API environment (`PERSONA_BASE_URL` is optional), then bond `provider` at
 * startup. Subscribe the Persona webhook to exactly `inquiry.approved`,
 * `inquiry.completed`, `inquiry.failed`, `inquiry.declined` and
 * `inquiry.expired` — `processWebhook` throws for every other event.
 *
 * Status mapping: `created`/`pending` → `pending`, `completed`/`approved` →
 * `verified`, `needs_review` → `processing`, `failed` → `requires_input`,
 * `declined`/`expired` → `canceled` (with `lastErrorCode` set to the Persona
 * status). If you decide inquiries with Persona Workflows or manual review,
 * use `createProvider({ requireApproval: true })` so only `approved` counts as
 * verified, and do not subscribe to `inquiry.completed`.
 *
 * @example
 * ```typescript
 * import { createVerificationSession, getVerificationStatus, setProvider } from '@molecule/api-kyc'
 * import { provider } from '@molecule/api-kyc-persona'
 *
 * setProvider(provider)
 *
 * const session = await createVerificationSession({
 *   userId: 'user-123',
 *   type: 'document',
 *   returnUrl: 'https://app.example.com/verify/done',
 * })
 * // Store session.sessionId on the user, then redirect them to session.url.
 *
 * const status = await getVerificationStatus(session.sessionId)
 * console.log(status.status)
 *
 * // A returning user whose inquiry is still pending needs a fresh link:
 * const resumed = await provider.resumeVerificationSession(session.sessionId)
 * console.log(resumed.url)
 * ```
 *
 * @remarks
 * - **The template decides the checks, not `type`.** Persona runs whatever the
 *   inquiry template is configured for; `type` is only recorded. Offer several
 *   types by mapping each to its own template:
 *   `createProvider({ templateIds: { document: 'itmpl_…', address: 'itmpl_…' } })`.
 *   Legacy `tmpl_…` and pinned `itmplv_…` IDs are sent with the attribute
 *   Persona expects for that prefix.
 * - **The plain `session.url` works only until the user submits a step.** Once
 *   an inquiry is `pending`, Persona requires a session token: call
 *   `provider.resumeVerificationSession(sessionId)` and redirect to its `url`.
 *   Resuming also reopens an `expired` inquiry. That URL carries the token —
 *   hand it only to the inquiry's owner, never log or store it.
 * - **`userId`, `type` and `metadata` live in the inquiry `note`** (JSON under
 *   a `molecule` key), because Persona inquiries have no free-form metadata.
 *   It is visible in the Persona Dashboard: keep PII out of `metadata`, and do
 *   not overwrite the note by hand. The user id is also sent as the Persona
 *   Account reference id (`meta.auto-create-account-reference-id`). If a
 *   webhook attribute allowlist or blocklist is configured, keep `note` and
 *   `reference-id` in the payload or events arrive without `userId`.
 * - **`returnUrl` becomes the inquiry's `redirect-uri`.** Persona appends
 *   `?inquiry-id=…` when it redirects; if the hosted-flow redirect allowlist is
 *   enabled in the Dashboard, the URL's domain must be on it. Landing there
 *   proves nothing — read status from the webhook or `getVerificationStatus`.
 * - **Webhooks:** pass the RAW body. The `Persona-Signature` header may hold
 *   several space-separated `t=…,v1=…` sets while a secret rotates; any valid,
 *   fresh set (default 300 s, `webhookToleranceSeconds`) is accepted. Refusals
 *   throw `PersonaWebhookError` with a `reason`: `signature_*` → answer 4xx;
 *   `unsupported_event` means the webhook is subscribed to an event this bond
 *   does not normalize. Events can arrive twice or out of order — make
 *   handling idempotent.
 * - **`cancelVerificationSession` expires the inquiry** (`POST
 *   /inquiries/{id}/expire`) and returns an already expired or declined
 *   inquiry unchanged.
 * - Persona HTTP errors throw `PersonaApiError` (`status`, `code` = first error
 *   title, `body`); timeouts, network failures and unusable responses throw
 *   `PersonaRequestError`. Neither is tagged with `statusCode`, so the API
 *   answers 500 rather than echoing Persona's status. Both are reported to
 *   `bond.failure` telemetry as `kyc-persona`. A missing secret throws the
 *   tagged `config.notConfigured` 503 before any request is sent.
 * - `PERSONA_BASE_URL` must be `https://` (`http://` only for localhost)
 *   because the API key travels in the `Authorization` header.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signature.js'
export * from './types.js'
