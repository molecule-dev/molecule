/**
 * Routing and directions core interface for molecule.dev.
 *
 * Defines the standard interface for server-side routing providers (Mapbox,
 * OSRM, …): routes between points with distance, travel time, geometry and
 * turn-by-turn steps, and travel-time / distance matrices between many
 * points. Bond a concrete provider such as `@molecule/api-directions-mapbox`
 * or `@molecule/api-directions-osrm` with `setProvider()`, then call
 * `getRoute()` / `getDistanceMatrix()`.
 *
 * @example
 * ```typescript
 * import {
 *   decodePolyline,
 *   getDistanceMatrix,
 *   getRoute,
 *   setProvider,
 * } from '@molecule/api-directions'
 * import { provider } from '@molecule/api-directions-mapbox'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Points are { lat, lng } — never GeoJSON [lng, lat] arrays.
 * const office = { lat: 37.7749, lng: -122.4194 }
 * const airport = { lat: 37.6213, lng: -122.379 }
 *
 * const routes = await getRoute(office, airport, { mode: 'driving', steps: true })
 * const best = routes[0] // routes are best first; [] when no route exists
 * if (best) {
 *   console.log(`${(best.distanceMeters / 1000).toFixed(1)} km, ${Math.round(best.durationSeconds / 60)} min`)
 *   console.log(best.legs[0]?.steps?.map((step) => step.instruction)) // one English sentence per maneuver
 *   const path = best.geometry ? decodePolyline(best.geometry) : [] // [{ lat, lng }, …] to draw
 * }
 *
 * // Which driver is closest (by travel time) to each pickup?
 * const drivers = [{ lat: 37.78, lng: -122.41 }, { lat: 37.76, lng: -122.43 }]
 * const { durationsSeconds } = await getDistanceMatrix(drivers, [office])
 * // durationsSeconds[driverIndex][0] — seconds, or null when unreachable
 * ```
 * @remarks
 * - **Points are `{ lat, lng }` in decimal degrees**, `lat` from -90 to 90 and
 *   `lng` from -180 to 180, both finite numbers. Anything else — a string
 *   from `req.query` (convert with `Number()` first), `NaN`, a GeoJSON
 *   `[lng, lat]` array, `{ latitude, longitude }` or `{ lat, lon }` — is
 *   refused BEFORE any request with a 400 error (`statusCode: 400`,
 *   `errorKey: 'directions.error.invalidPoint'`) whose message names the
 *   field and the fix. Unknown modes and non-boolean flags are refused the
 *   same way (`directions.error.invalidOptions`). Bonds run the same checks
 *   (`assertGeoPoint()`, `assertDirectionsOptions()`) where they build the
 *   vendor URL, so calling a provider directly is just as safe.
 * - **No route is not an error.** `getRoute()` resolves `[]` when the
 *   provider found no route (an island with no ferry, a point far from any
 *   road), and a matrix cell is `null` when that pair has no route. Always
 *   handle the empty / `null` case — show "no route found", never assume
 *   `routes[0]` exists.
 * - **A failed request REJECTS**: provider not configured (a tagged 503,
 *   `config.notConfigured`, naming the missing setting), vendor unreachable,
 *   rate limited, or out of quota. Catch it where a route is optional.
 * - **Units are meters and seconds**, as numbers (convert for display:
 *   `distanceMeters / 1000` km, `distanceMeters / 1609.344` mi,
 *   `durationSeconds / 60` min). Durations are the provider's estimate for
 *   the mode — traffic-free unless the bond says otherwise.
 * - **Routes are best first.** `alternatives: true` asks for more, but a
 *   provider returns alternatives only when a meaningfully different route
 *   exists — expect 1 to 3 routes, sometimes just 1.
 * - **Legs and steps:** a route has one leg per segment — `waypoints.length + 1`
 *   — in travel order. Each leg carries `steps` only when `steps: true` was
 *   requested; step `instruction`s are English sentences ("Turn left onto
 *   Main Street").
 * - **`geometry` is an encoded polyline at precision 5** (Google's format,
 *   `POLYLINE_PRECISION`). `decodePolyline()` turns it into `{ lat, lng }`
 *   points; for GeoJSON, map each to `[lng, lat]`.
 * - **`getDistanceMatrix()` is optional for providers.** Both first-party
 *   bonds implement it; with a provider that does not, it rejects with an
 *   error naming the provider. Vendors cap the points per request (Mapbox:
 *   25 origins + destinations in total) — larger requests are refused with a
 *   400 (`directions.error.tooManyPoints`) rather than silently split into
 *   many billable requests.
 * - **Locations are personal data.** Validation messages never echo
 *   coordinates, and bonds never send them to failure telemetry; do not log
 *   routes next to user identifiers without a reason.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './polyline.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
