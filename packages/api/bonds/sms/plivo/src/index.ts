/**
 * Plivo SMS and MMS provider for molecule.dev.
 *
 * Implements the `@molecule/api-sms` interface (`send`, `sendBulk`,
 * `getStatus`) with Plivo's Messaging REST API v1 over the runtime's global
 * `fetch` — zero runtime dependencies beyond molecule's own packages. Bond the
 * ready-made `provider` (or `createProvider({...})` for explicit config) with
 * `setProvider()` from `@molecule/api-sms`. Configuration comes from
 * `PLIVO_AUTH_ID`, `PLIVO_AUTH_TOKEN` and `PLIVO_FROM_NUMBER` (all required)
 * plus the optional `PLIVO_BASE_URL`, read on EVERY call, so the API boots
 * without them and the first send throws a clean `config.notConfigured` error
 * (503) naming the missing key.
 *
 * Delivery-status polling IS supported: `getStatus(id)` reads Plivo's
 * `message_state`. `options.scheduledAt` is NOT supported (Plivo has no
 * scheduled send) and is rejected before any request; delay the send with a
 * job scheduler. For MMS call `provider.send(to, text, { mediaUrls: [...] })`
 * directly — the core `send()` options type has no `mediaUrls`.
 *
 * @example
 * ```typescript
 * import { getStatus, send, setProvider } from '@molecule/api-sms'
 * import {
 *   PLIVO_SIGNATURE_V2_HEADER,
 *   PLIVO_SIGNATURE_V2_NONCE_HEADER,
 *   provider,
 *   verifyWebhookSignatureV2,
 * } from '@molecule/api-sms-plivo'
 *
 * // Bond at startup (reads PLIVO_* env vars on each call)
 * setProvider(provider)
 *
 * // Send an SMS and ask Plivo to POST delivery updates to your API
 * const result = await send('+14155550123', 'Your code is 123456', {
 *   callbackUrl: 'https://api.example.com/webhooks/plivo/sms-status',
 * })
 *
 * // Poll the delivery state
 * const status = await getStatus(result.id)
 * console.log(status.status) // 'queued' | 'sent' | 'delivered' | 'failed'
 *
 * // MMS goes through the provider directly (Plivo-specific option)
 * await provider.send('+14155550123', 'Your receipt', {
 *   mediaUrls: ['https://cdn.example.com/receipts/42.png'],
 * })
 *
 * // In the status-callback route: verify the request came from Plivo
 * const headers = new Headers() // the incoming request's headers
 * const fromPlivo = verifyWebhookSignatureV2(
 *   'https://api.example.com/webhooks/plivo/sms-status',
 *   headers.get(PLIVO_SIGNATURE_V2_NONCE_HEADER),
 *   headers.get(PLIVO_SIGNATURE_V2_HEADER),
 * )
 * console.log(fromPlivo)
 * ```
 *
 * @remarks
 * - **One recipient per `send()`**: Plivo reads `<` in `dst` as a recipient
 *   delimiter, so a `to` containing `<` is refused (it would text numbers the
 *   caller never chose). `sendBulk()` sends each message in turn and counts a
 *   failed one instead of throwing.
 * - **`send()` always returns `status: 'queued'`** — Plivo answers 202 with the
 *   message UUID (`result.id`); delivery is reported later via `getStatus()` or
 *   the status callback. `getStatus()` maps `undelivered`, `failed` and
 *   `rejected` to `'failed'` with an `error` such as
 *   `Plivo message undelivered (error code 30)`. Plivo's message object has no
 *   delivery timestamp, so `deliveredAt` is never set.
 * - **Webhook signatures**: Plivo's Messaging docs say SMS callbacks carry
 *   `X-Plivo-Signature-V2` + `X-Plivo-Signature-V2-Nonce` → use
 *   `verifyWebhookSignatureV2(url, nonce, signature)`. Requests carrying
 *   `X-Plivo-Signature-V3` + `X-Plivo-Signature-V3-Nonce` (Plivo's Voice
 *   callbacks) → use `verifyWebhookSignatureV3(method, url, params, nonce,
 *   signature)`, which also covers the POST body. Both compare in constant
 *   time, return `false` for missing/malformed headers, and default the token
 *   to `PLIVO_AUTH_TOKEN` (the `-Ma-` headers need the MAIN account's token).
 *   Pass the exact public URL Plivo called (behind a proxy, use the configured
 *   callback URL — not one rebuilt from `req.protocol`). V2 does not sign the
 *   body: re-check with `getStatus()` before acting on a callback's state.
 *   Neither version carries a timestamp, so they do not stop a replayed
 *   request; dedupe on the nonce if that matters.
 * - **Errors**: a Plivo non-2xx (or a 2xx without a `message_uuid`) throws
 *   `PlivoApiError` with `status`, `code` (Plivo's `error_code`, when present)
 *   and `body` (`{ api_id, error }`). It is deliberately NOT tagged with
 *   `statusCode`, so the API answers a generic 500 instead of echoing Plivo's
 *   401/400. Every vendor HTTP error and network failure is also reported via
 *   `trackBondFailure` (bond `sms-plivo`) before it is rethrown.
 * - **Trial accounts** can only text numbers verified in the Plivo console
 *   (Phone Numbers → Sandbox Numbers); US/Canada traffic needs a Plivo number
 *   as the sender. Requests time out after 30 s (`config.timeoutMs`).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
