/**
 * HubSpot CRM provider for molecule.dev.
 *
 * @see https://developers.hubspot.com/docs/api/crm/understanding-the-crm
 *
 * @example
 * ```typescript
 * import { createDeal, setProvider, upsertContact } from '@molecule/api-crm'
 * import { createProvider, verifyWebhookSignature } from '@molecule/api-crm-hubspot'
 *
 * // Bond HubSpot once at startup (reads HUBSPOT_ACCESS_TOKEN on each call).
 * // List custom properties you want back on every read.
 * setProvider(createProvider({ contactProperties: ['plan_tier'] }))
 *
 * // After sign-up: create or update the contact by email. Wrap CRM sync so a
 * // HubSpot outage never fails the sign-up itself.
 * try {
 *   const contact = await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     lifecycleStage: 'lead',
 *     properties: { plan_tier: 'pro' },
 *   })
 *   await createDeal({
 *     name: 'Pro plan — Ada',
 *     stage: 'appointmentscheduled', // the stage's INTERNAL id
 *     amount: 1200,
 *     contactIds: [contact.id],
 *   })
 * } catch (error) {
 *   console.error('CRM sync failed; retry later', error)
 * }
 *
 * // Webhook route: verify against the RAW body and the full public URL.
 * // app.post('/webhooks/hubspot', express.raw({ type: 'application/json' }), (req, res) => {
 * const valid = verifyWebhookSignature({
 *   method: 'POST',
 *   url: 'https://api.example.com/webhooks/hubspot',
 *   rawBody: '[{"eventId":1,"subscriptionType":"contact.creation","objectId":51}]',
 *   signature: 'value of req.headers["x-hubspot-signature-v3"]',
 *   timestamp: 'value of req.headers["x-hubspot-request-timestamp"]',
 * })
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the HubSpot CRM REST API with the
 *   runtime's global `fetch`** (`https://api.hubapi.com`, 15 s timeout,
 *   `redirect: 'error'` so the bearer token is never replayed to another
 *   host), and verifies webhooks with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `HUBSPOT_ACCESS_TOKEN` (a
 *   private app token) and the optional `HUBSPOT_BASE_URL` are read on EACH
 *   call — never at import time. A missing token throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming
 *   `HUBSPOT_ACCESS_TOKEN`. The token needs the `crm.objects.contacts.*` and
 *   `crm.objects.deals.*` read/write scopes (`crm.objects.companies.*` when
 *   deals link companies); a missing scope fails with status 403.
 * - **`upsertContact()` updates by email first** (`PATCH
 *   /crm/v3/objects/contacts/{email}?idProperty=email`), creates the contact
 *   on a 404, and updates again on a 409 (a concurrent call created it
 *   first), so repeated and concurrent calls never duplicate a contact. The
 *   email is trimmed and lower-cased; input without one throws a
 *   `TypeError`. Every write is read back, so the result has every stored
 *   field.
 * - **`findContactByEmail()` uses `GET …/contacts/{email}?idProperty=email`,
 *   never the search endpoint**: it sees a contact the moment
 *   `upsertContact()` returns, where search lags by seconds. It matches the
 *   PRIMARY email only.
 * - **Ids are HubSpot record ids** — strings of digits. Getters resolve
 *   `null` for anything else; `deleteContact()` / `updateDeal()` / the
 *   `contactIds` / `companyIds` lists throw a `TypeError` for anything else
 *   (an email passed as an id is called out by name).
 * - **`deleteContact()` archives the contact** (HubSpot keeps it restorable
 *   for 90 days). It is not a GDPR erasure — use HubSpot's GDPR delete for
 *   that.
 * - **Lifecycle stage only moves forward** in HubSpot: to set an earlier
 *   stage, first clear it with `properties: { lifecyclestage: null }`, then
 *   set the new value in a second call.
 * - **Deals use internal ids for `stage` and `pipeline`** (default pipeline
 *   `'default'`, stages such as `'appointmentscheduled'`, `'closedwon'`); a
 *   label fails with HubSpot's 400. `createDeal()` links `contactIds` /
 *   `companyIds` in the same call with HubSpot's default association types
 *   (deal → contact `3`, deal → company `5`). `updateDeal()` with either
 *   list replaces that association set through the v4 default-association
 *   endpoints. A deal read always carries both lists, complete.
 * - **`listDeals({ stage })` uses the search endpoint**: it indexes new and
 *   changed deals a few seconds late and stops after 10,000 results. Without
 *   `stage`, the object list has neither limit. Page sizes are clamped to
 *   1–100 (default 100).
 * - **Values are strings on the wire.** Numbers and booleans are sent as
 *   their text, `null` clears a property, and custom properties come back as
 *   strings. Custom properties are read only when listed in
 *   `createProvider({ contactProperties, dealProperties })` or just written.
 * - **Failures throw `HubSpotApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, HubSpot's `category`
 *   (`VALIDATION_ERROR`, `RATE_LIMITS`, …), `correlationId` and `operation`,
 *   after reporting the class through `trackBondFailure`. A rate limit is
 *   status 429: back off and retry. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500.
 *   Nothing is retried automatically.
 * - **`verifyWebhookSignature()` checks signature v3** with
 *   `HUBSPOT_CLIENT_SECRET` (or `clientSecret`): HMAC-SHA256 over method +
 *   URL + raw body + timestamp, compared with `timingSafeEqual`, rejecting
 *   requests signed more than five minutes from now. It returns `false` for
 *   any bad request and throws only for server mistakes (no secret, a
 *   relative `url`, a parsed body). v1/v2 signatures are not accepted.
 *
 * @module
 */

export * from './browser-guard.js'
export type { HubSpotRequest, HubSpotResponse } from './client.js'
export {
  HUBSPOT_DEFAULT_BASE_URL,
  HUBSPOT_TIMEOUT_MS,
  HubSpotApiError,
  hubspotRequest,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
