/**
 * Shipping core interface for molecule.dev.
 *
 * Defines the standard interface for shipping/carrier providers
 * (EasyPost, Shippo, etc.). Used for rate quotes, label generation,
 * label voiding, and package tracking.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider, createShipment, createLabel, trackPackage } from '@molecule/api-shipping'
 * import { provider } from '@molecule/api-shipping-easypost'
 *
 * setProvider(provider)
 *
 * // 1. Create shipment: returns provider shipmentId + ShippingRate[] (carrying rateId).
 * const { shipmentId, rates } = await createShipment({
 *   from: { street1: '1 Market St', city: 'San Francisco', postalCode: '94105', country: 'US' },
 *   to: { street1: '350 5th Ave', city: 'New York', postalCode: '10118', country: 'US' },
 *   parcels: [{ length: 10, width: 6, height: 4, weight: 2, distanceUnit: 'in', massUnit: 'lb' }],
 * })
 *
 * // 2. Purchase using the persisted shipmentId and exact ShippingRate from step 1.
 * const label = await createLabel(shipmentId, rates[0])
 *
 * // 3. Track using values from the purchased label.
 * const status = await trackPackage(label.carrier, label.trackingNumber)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Persist shipment and rate IDs:** call `createShipment()` (not display-only
 *   `getRates()`) and persist both `shipmentId` and the intact {@link ShippingRate}
 *   objects (carrying `rateId` and string `MonetaryAmount.amount`) between quote and
 *   purchase. Re-quote stale quotes before buying; bonds reject hand-rebuilt rates.
 * - **Claim purchase before creating label:** atomically claim the shipment row (e.g.
 *   conditional `quoted -> purchasing` update checking `affected === 1`) before calling
 *   `createLabel(shipmentId, rate)` so concurrent requests cannot buy duplicate labels.
 * - **Reconcile ambiguous responses before retrying:** if `createLabel()` fails
 *   ambiguously (timeout, 5xx, or dropped connection after dispatch), do not blindly
 *   reset to `quoted` or re-buy. Reconcile carrier state first to prevent double billing.
 * - **Store label copy and validate inputs:** download and persist the label from
 *   expiring `labelUrl` behind an ownership-checked route. Validate ISO 3166-1 alpha-2
 *   `country` and explicit `distanceUnit`/`massUnit` server-side; use decimal-safe math
 *   for string {@link MonetaryAmount.amount}; use provider test keys in development.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip). Run against the
 * provider's test mode (test API key) so labels are free test artifacts:
 * - [ ] Requesting rates for a real parcel renders multiple carrier/service options with
 *   price and ETA (compare decimal-safe string `amount.amount`, never NaN or floats).
 * - [ ] Re-quoting with a heavier or farther parcel increases prices, proving live quotes.
 * - [ ] Buying a label for a quoted rate returns a real PDF/PNG/ZPL artifact and
 *   `trackingNumber` using the persisted `shipmentId` and exact `ShippingRate` (`rateId`).
 * - [ ] The label artifact is fetched and stored on app storage and served through an
 *   ownership-checked route (not the expiring raw vendor `labelUrl`).
 * - [ ] `trackPackage(carrier, trackingNumber)` renders status plus oldest-to-newest
 *   tracking events; unsigned inbound webhooks are rejected.
 * - [ ] Bad addresses or provider errors surface readable UI messages; provider keys stay
 *   server-side and users can only access their own shipments.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './shipping.js'
export * from './types.js'
