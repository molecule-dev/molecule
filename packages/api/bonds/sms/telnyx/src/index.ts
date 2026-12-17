/**
 * Telnyx SMS and MMS provider for molecule.dev.
 *
 * Implements the `@molecule/api-sms` interface on the Telnyx Messaging REST
 * API v2 (`POST /v2/messages`, `GET /v2/messages/{id}`) with the runtime's
 * global `fetch` — no vendor SDK. Also verifies Telnyx's Ed25519-signed
 * delivery webhooks with `node:crypto`.
 *
 * @example
 * ```typescript
 * import { send, setProvider } from '@molecule/api-sms'
 * import { createProvider } from '@molecule/api-sms-telnyx'
 *
 * // Bond at startup. Reads TELNYX_API_KEY and TELNYX_FROM_NUMBER (or
 * // TELNYX_MESSAGING_PROFILE_ID) from the environment on every call.
 * setProvider(createProvider())
 *
 * const result = await send('+15557654321', 'Your code is 123456', {
 *   callbackUrl: 'https://api.example.com/webhooks/telnyx',
 * })
 * console.log(result.id, result.status) // '40385f64-…', 'queued'
 *
 * // MMS: call the provider directly for Telnyx-only options.
 * const telnyx = createProvider()
 * await telnyx.send('+15557654321', 'Your receipt', {
 *   mediaUrls: ['https://example.com/receipt.png'],
 * })
 * ```
 *
 * @remarks
 * - **The sender must be a Telnyx number assigned to a messaging profile.**
 *   A number with no messaging profile cannot send. Set `TELNYX_FROM_NUMBER`
 *   (E.164), or leave it unset and set `TELNYX_MESSAGING_PROFILE_ID` to let
 *   the profile's number pool pick the sender. An alphanumeric sender ID in
 *   `from` also needs `TELNYX_MESSAGING_PROFILE_ID`; the profile id is sent
 *   only in those cases (or when `options.messagingProfileId` names one).
 * - **US traffic from a 10DLC long code needs a registered 10DLC brand and
 *   campaign** in Telnyx; carriers block unregistered traffic and the message
 *   ends up `failed` with Telnyx's reason in `getStatus().error`.
 * - **Secrets are read on every call, not at `createProvider()` time** (unlike
 *   the Twilio bond), so `setProvider(createProvider())` always succeeds and a
 *   secret filled in later works without a restart. A missing
 *   `TELNYX_API_KEY`, or no sender at all, throws the tagged
 *   `config.notConfigured` error (HTTP 503) on first use. In `sendBulk()` that
 *   error is rethrown rather than counted as N failed messages.
 * - **Telnyx HTTP errors throw `TelnyxApiError`** (`status`, Telnyx `code`,
 *   parsed `body`). It is deliberately untagged, so the API answers 500 rather
 *   than echoing Telnyx's 401/422 to the app's caller.
 * - **`options.scheduledAt` uses `POST /v2/messages/schedule`** with
 *   `send_at`; Telnyx rejects times outside its scheduling window with a
 *   `TelnyxApiError`. A scheduled message reports `queued` until it is sent.
 * - **Statuses:** `scheduled`/`queued` → `queued`; `sending`/`sent`/
 *   `delivery_unconfirmed` → `sent`; `delivered` → `delivered`;
 *   `sending_failed`/`delivery_failed`/`expired` → `failed`.
 * - **Delivery webhooks:** `options.callbackUrl` becomes the message's
 *   `webhook_url`. In the route, call
 *   `parseWebhookEvent(req.rawBody, req.headers)`: it checks the
 *   `telnyx-signature-ed25519` and `telnyx-timestamp` headers against
 *   `TELNYX_PUBLIC_KEY` (fail-closed: unset throws `config.notConfigured`),
 *   rejects timestamps more than 5 minutes off, and returns the event with
 *   `status` (the same `SMSStatus` `getStatus()` returns) for outbound
 *   `message.sent` / `message.finalized` events. Pass the RAW body: the
 *   signature covers the exact bytes, so a parsed object is refused. An
 *   invalid signature throws `TelnyxWebhookError` (tagged 400). Telnyx retries
 *   deliveries; de-duplicate on `event.id`.
 * - **MMS** (`options.mediaUrls`) works for US and Canada numbers; media URLs
 *   must be publicly reachable.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
