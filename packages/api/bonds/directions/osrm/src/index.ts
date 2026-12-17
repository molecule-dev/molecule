/**
 * OSRM directions provider for molecule.dev — open-source routing on
 * OpenStreetMap data, self-hosted or against the public demo server.
 *
 * @see https://project-osrm.org/docs/v5.24.0/api/
 *
 * @example
 * ```typescript
 * import { getDistanceMatrix, getRoute, setProvider } from '@molecule/api-directions'
 * import { createProvider, provider } from '@molecule/api-directions-osrm'
 *
 * // Bond OSRM once at startup (reads OSRM_BASE_URL on each request).
 * setProvider(provider)
 * // …or with your own settings:
 * // setProvider(createProvider({ profiles: { walking: 'foot', cycling: 'bike' }, userAgent: 'my-app/1.0' }))
 *
 * const routes = await getRoute(
 *   { lat: 52.517037, lng: 13.38886 },
 *   { lat: 52.496891, lng: 13.385983 },
 *   { steps: true },
 * )
 * // → [{ distanceMeters: 2833.4, durationSeconds: 402.7, geometry: 'mfp_I…',
 * //      legs: [{ distanceMeters: 2833.4, durationSeconds: 402.7,
 * //               steps: [{ instruction: 'Head south on Friedrichstraße', distanceMeters: 520.1,
 * //                         durationSeconds: 80.2, name: 'Friedrichstraße' }, …] }] }]
 *
 * const { durationsSeconds } = await getDistanceMatrix(
 *   [{ lat: 52.517037, lng: 13.38886 }],
 *   [{ lat: 52.496891, lng: 13.385983 }, { lat: 52.5206, lng: 13.4094 }],
 * )
 * ```
 * @remarks
 * - **Zero dependencies — talks to the OSRM HTTP API v1 with the runtime's
 *   global `fetch`**: `GET /route/v1/{profile}/{coordinates}` for routes and
 *   `GET /table/v1/{profile}/{coordinates}` for matrices, with redirects
 *   refused, a 10 s timeout, and a `User-Agent` header. OSRM needs no key.
 * - **Pick the server per mode.** One osrm-routed instance serves only the
 *   profile its data was built with and ignores the profile in the URL, so
 *   the server decides whether a route is for a car, a bike or on foot. Each
 *   mode reads `OSRM_<MODE>_BASE_URL` (`OSRM_DRIVING_BASE_URL`,
 *   `OSRM_WALKING_BASE_URL`, `OSRM_CYCLING_BASE_URL`), then `OSRM_BASE_URL`
 *   (one server, or a proxy routing `/walking/`, `/cycling/`, … to one
 *   instance per profile), then the public demo server
 *   `https://router.project-osrm.org`. Read on EACH request, never at import.
 * - **The demo server routes cars only.** Walking or cycling that would
 *   reach it throws a tagged config-missing error (clean 503,
 *   `config.notConfigured`) naming `OSRM_WALKING_BASE_URL` /
 *   `OSRM_CYCLING_BASE_URL` instead of silently answering with a driving
 *   route. Its usage policy also limits you to about one request per second
 *   with no heavy use — self-host for production (the osrm-backend Docker
 *   image builds a region in minutes).
 * - **Input is validated where it enters the URL.** Every point goes
 *   through the core's `assertGeoPoint()` (finite `lat` in [-90, 90], `lng`
 *   in [-180, 180]) and is written as plain decimals (6 places, never
 *   exponent notation), so nothing but numbers can reach the path. Invalid
 *   input throws the core's 400 errors before any request.
 * - **Instructions are written by the bond.** OSRM describes maneuvers as
 *   data, so each step's English `instruction` is built from its type,
 *   modifier, roundabout exit and road ("Turn left onto Main Street",
 *   "Enter the roundabout and take the 2nd exit onto Ring Road"). Step
 *   `name` is the road name, else its `ref` (e.g. `'A 100'`).
 * - **Geometry** is requested as `geometries=polyline` (precision 5, the
 *   core's `POLYLINE_PRECISION`) with `overview=full` by default; choose
 *   `'simplified'` for smaller responses or `'none'` to omit it.
 * - **No route is an answer, not an error.** `NoRoute` / `NoSegment` (which
 *   OSRM sends with HTTP 400) resolve `[]` from `getRoute()`, and
 *   `NoRoute` / `NoSegment` / `NoTable` an all-`null` matrix; unreachable
 *   pairs in a matrix are `null` cells.
 * - **Too many points** — beyond the server's `--max-viaroute-size` /
 *   `--max-table-size` — is the server's `TooBig`, thrown as the core's 400
 *   (`directions.error.tooManyPoints`).
 * - **No usable answer throws `OsrmApiError`** — a refused query, a rate
 *   limit, any other non-2xx, a network failure, a timeout, or a body
 *   without the documented shape — carrying `status`, OSRM's `code` and the
 *   `body`, after reporting the class (status and code only) through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500.
 *
 * @module
 */

export * from './browser-guard.js'
export type { OsrmOperation } from './client.js'
export {
  OSRM_DEFAULT_BASE_URL,
  OSRM_DEFAULT_USER_AGENT,
  OSRM_MODE_BASE_URL_ENV,
  OSRM_TIMEOUT_MS,
  OsrmApiError,
  resolveOsrmBaseUrl,
} from './client.js'
export type { StepPosition } from './instructions.js'
export { describeStep } from './instructions.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
