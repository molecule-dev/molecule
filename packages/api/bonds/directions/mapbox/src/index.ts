/**
 * Mapbox directions provider for molecule.dev.
 *
 * @see https://docs.mapbox.com/api/navigation/directions/
 * @see https://docs.mapbox.com/api/navigation/matrix/
 *
 * @example
 * ```typescript
 * import { getDistanceMatrix, getRoute, setProvider } from '@molecule/api-directions'
 * import { createProvider, provider } from '@molecule/api-directions-mapbox'
 *
 * // Bond Mapbox once at startup (reads MAPBOX_ACCESS_TOKEN on each request).
 * setProvider(provider)
 * // …or with your own settings:
 * // setProvider(createProvider({ traffic: true, overview: 'simplified', timeoutMs: 5_000 }))
 *
 * const routes = await getRoute(
 *   { lat: 37.7749, lng: -122.4194 },
 *   { lat: 37.6213, lng: -122.379 },
 *   { mode: 'driving', alternatives: true, steps: true },
 * )
 * // → [{ distanceMeters: 21503.2, durationSeconds: 1288.4, geometry: 'kqreFf~ajV…',
 * //      legs: [{ distanceMeters: 21503.2, durationSeconds: 1288.4,
 * //               steps: [{ instruction: 'Drive south on Market Street.', distanceMeters: 120.5,
 * //                         durationSeconds: 21.2, name: 'Market Street' }, …] }] }, …]
 *
 * // Up to 25 origins + destinations per matrix (10 with traffic: true).
 * const { durationsSeconds, distancesMeters } = await getDistanceMatrix(
 *   [{ lat: 37.78, lng: -122.41 }, { lat: 37.76, lng: -122.43 }],
 *   [{ lat: 37.7749, lng: -122.4194 }],
 * )
 * ```
 * @remarks
 * - **Zero dependencies — talks to Mapbox's REST APIs with the runtime's
 *   global `fetch`**: `GET /directions/v5/mapbox/{profile}/{coordinates}`
 *   for routes and `GET /directions-matrix/v1/mapbox/{profile}/{coordinates}`
 *   for matrices, with redirects refused and a 10 s timeout. Mapbox takes the
 *   token only as an `access_token` query parameter, so the request URL is
 *   never logged, put in an error, or sent to telemetry.
 * - **Configuration is lazy and env-driven**: `MAPBOX_ACCESS_TOKEN`
 *   (required; the same key `@molecule/api-geolocation-mapbox` uses) and
 *   `MAPBOX_BASE_URL` (optional; an egress proxy or test double — https, or
 *   http only for this machine) are read on EACH request, never at import
 *   time. A request while the token is unset throws a tagged config-missing
 *   error (clean 503 / `config.notConfigured`) naming `MAPBOX_ACCESS_TOKEN`
 *   — even an empty matrix that needs no request, so a missing token
 *   surfaces in development.
 * - **Input is validated where it enters the URL.** Every point goes
 *   through the core's `assertGeoPoint()` (finite `lat` in [-90, 90], `lng`
 *   in [-180, 180]) and is written as plain decimals (6 places, never
 *   exponent notation), so nothing but numbers can reach the path. Invalid
 *   input throws the core's 400 errors before any request.
 * - **Limits are checked before the request:** a route takes at most 25
 *   points (origin + waypoints + destination); a matrix at most 25 origins +
 *   destinations, or 10 with `traffic: true`. More throws a 400
 *   (`directions.error.tooManyPoints`) — split large matrices yourself, since
 *   every request is billed.
 * - **Modes map to Mapbox profiles:** `driving` → `mapbox/driving` (or
 *   `mapbox/driving-traffic` with `createProvider({ traffic: true })`),
 *   `walking` → `mapbox/walking`, `cycling` → `mapbox/cycling`.
 * - **Geometry** is requested as `geometries=polyline` (precision 5, the
 *   core's `POLYLINE_PRECISION`) with `overview=full` by default; choose
 *   `'simplified'` for smaller responses or `'none'` to omit it.
 * - **Steps** carry Mapbox's English `maneuver.instruction`, the step
 *   distance and duration, and the road `name` (or its `ref`, e.g.
 *   `'I 80'`), absent when the road is unnamed.
 * - **No route is an answer, not an error.** `NoRoute` / `NoSegment` resolve
 *   `[]` from `getRoute()` and an all-`null` matrix; unreachable pairs in a
 *   matrix are `null` cells.
 * - **No usable answer throws `MapboxDirectionsApiError`** — an invalid or
 *   unscoped token (401/403), a rate limit (429), any other non-2xx, a
 *   network failure, a timeout, or a body without the documented shape —
 *   carrying `status`, Mapbox's `code` and the `body`, after reporting the
 *   class (status and code only) through `trackBondFailure`. It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing Mapbox's status.
 *
 * @module
 */

export * from './browser-guard.js'
export type { MapboxOperation } from './client.js'
export {
  MAPBOX_DEFAULT_BASE_URL,
  MAPBOX_TIMEOUT_MS,
  MapboxDirectionsApiError,
  requireMapboxAccessToken,
  resolveMapboxBaseUrl,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
