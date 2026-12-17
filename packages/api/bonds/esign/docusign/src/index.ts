/**
 * DocuSign e-signature provider for molecule.dev.
 *
 * Implements the `@molecule/api-esign` `EsignProvider` contract against the
 * DocuSign eSignature REST API v2.1 with global `fetch` and `node:crypto`
 * (no DocuSign SDK): create and send envelopes (raw `Buffer`, a hosted
 * `{ url }` this server downloads, or a `{ templateId, prefill }` composite
 * template), poll status, void, download the combined signed PDF, and verify
 * + normalize DocuSign Connect webhooks (HMAC-SHA256). Authenticates with a
 * ready access token or an RS256 JWT Grant whose token is cached and
 * refreshed automatically.
 *
 * @example
 * ```typescript
 * import { createSignatureRequest, setProvider } from '@molecule/api-esign'
 * import { provider } from '@molecule/api-esign-docusign'
 *
 * setProvider(provider)
 *
 * const request = await createSignatureRequest({
 *   title: 'Lease Agreement',
 *   signers: [{ name: 'Alice Tenant', email: 'alice@example.com', role: 'Tenant' }],
 *   document: { templateId: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', prefill: { monthlyRent: 1800 } },
 * })
 * console.log(request.id, request.status)
 * ```
 *
 * @remarks
 * - **Pass the RAW body to `processWebhook`.** Connect signs the exact bytes
 *   it sent (`X-DocuSign-Signature-1` = base64 HMAC-SHA256 keyed by
 *   `DOCUSIGN_WEBHOOK_SECRET`), so call `processWebhook(req.headers, req.rawBody)`
 *   (or mount the route with `express.raw({ type: 'application/json' })` and
 *   pass `req.body`). A parsed object throws a `TypeError` naming this fix; a
 *   bad signature throws `DocuSignWebhookError` (tagged 400).
 * - **Connect is configured in DocuSign, not by this bond.** DocuSign Admin →
 *   Connect → Add Configuration: point it at your webhook URL, choose the
 *   JSON (SIM) data format, enable "Include HMAC Signature" with the key in
 *   `DOCUSIGN_WEBHOOK_SECRET`, include envelope data (so events carry the
 *   signer email), and subscribe to Envelope Completed / Declined / Voided and
 *   Recipient Completed / Declined. Respond 2xx quickly — Connect retries
 *   anything else.
 * - **JWT Grant needs one-time consent.** The user in `DOCUSIGN_USER_ID` must
 *   consent once to the `signature impersonation` scopes; until then the token
 *   endpoint answers `consent_required`, and the thrown `DocuSignApiError`
 *   carries the exact consent URL. `DOCUSIGN_ACCESS_TOKEN`, when set, wins over
 *   JWT Grant but expires after about 8 hours.
 * - **The default base URL is the developer sandbox** (`https://demo.docusign.net/restapi`).
 *   Production base URLs are account-specific: set `DOCUSIGN_BASE_URL` to the
 *   Account Base URI from Apps and Keys (`https://na1.docusign.net`, with or
 *   without `/restapi`); the JWT Grant OAuth host follows it automatically.
 * - **`{ url }` documents are fetched by your server** (https only, public
 *   hosts only, no redirects, at most 25 MB). Pass only URLs your app
 *   controls, never user-supplied ones; use a `Buffer` for local files.
 * - **Template prefill matches fields by Data Label**: strings and numbers set
 *   text fields, booleans set checkboxes. Each signer fills the template role
 *   named by `role` (default `Signer 1`, `Signer 2`, …), which must match a role
 *   on the template.
 * - DocuSign has no `expired` envelope status: an expired envelope is voided
 *   with an expiry reason, which this bond reports as `expired` (other voids
 *   are `cancelled`). Envelopes without placed fields use free-form signing.
 * - Every request sends real emails to signers — use addresses you control in
 *   development. Secrets are read lazily at call time; a missing one throws a
 *   tagged `config.notConfigured` error naming the key.
 *
 * @see https://developers.docusign.com/docs/esign-rest-api/reference/
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './envelope.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
