/**
 * OSRM implementation of `DirectionsProvider`: routes from the `route`
 * service and travel-time / distance matrices from the `table` service of
 * the OSRM HTTP API v1.
 *
 * @module
 */

import type {
  DirectionsOptions,
  DirectionsProvider,
  DistanceMatrixOptions,
  DistanceMatrixResult,
  GeoPoint,
  Route,
  RouteLeg,
  RouteStep,
  TravelMode,
} from '@molecule/api-directions'
import {
  assertDirectionsOptions,
  assertDistanceMatrixOptions,
  assertGeoPoint,
  assertGeoPoints,
  DEFAULT_TRAVEL_MODE,
} from '@molecule/api-directions'

import type { OsrmOperation } from './client.js'
import {
  invalidOsrmResponse,
  isRecord,
  OSRM_DEFAULT_USER_AGENT,
  OSRM_TIMEOUT_MS,
  requestOsrm,
  resolveOsrmBaseUrl,
} from './client.js'
import { describeStep, roadOf } from './instructions.js'
import type { OsrmDirectionsConfig, OsrmOverview } from './types.js'

/** Every supported geometry detail level. */
const OVERVIEWS: readonly OsrmOverview[] = ['full', 'simplified', 'none']

/** What a profile path segment may contain. */
const PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/

/**
 * Formats one coordinate for an OSRM URL: at most 6 decimals (about 0.1 m)
 * and never exponent notation (`String(1e-7)` is `'1e-7'`).
 * @param value - A validated, finite coordinate.
 * @returns The coordinate as plain decimal digits.
 */
const formatCoordinate = (value: number): string => String(Number(value.toFixed(6)))

/**
 * Validates a point where it enters the URL and formats it as OSRM's
 * `{lng},{lat}`.
 * @param point - The point.
 * @param label - What the point is, for the validation message.
 * @returns The `lng,lat` pair.
 * @throws {TypeError | RangeError} When the point is invalid (400).
 */
const formatPoint = (point: GeoPoint, label: string): string => {
  assertGeoPoint(point, label)
  return `${formatCoordinate(point.lng)},${formatCoordinate(point.lat)}`
}

/**
 * Reads a non-negative finite number from a response object.
 * @param source - The object.
 * @param field - The field name.
 * @param operation - The provider operation, for the error.
 * @param where - Where the object sits in the body, for the error.
 * @returns The number.
 * @throws {OsrmApiError} When the field is not a non-negative finite number.
 */
const readMeasure = (
  source: Record<string, unknown>,
  field: string,
  operation: OsrmOperation,
  where: string,
): number => {
  const value = source[field]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidOsrmResponse(operation, `${where}.${field} is not a non-negative number`)
  }
  return value
}

/**
 * Maps one OSRM step, writing its English instruction.
 * @param step - The raw step.
 * @param legIndex - Index of the step's leg.
 * @param legCount - How many legs the route has.
 * @param where - Where it sits in the body, for errors.
 * @returns The step.
 * @throws {OsrmApiError} When the step does not have the documented shape.
 */
const toStep = (step: unknown, legIndex: number, legCount: number, where: string): RouteStep => {
  if (!isRecord(step)) throw invalidOsrmResponse('getRoute', `${where} is not an object`)
  if (!isRecord(step.maneuver)) {
    throw invalidOsrmResponse('getRoute', `${where}.maneuver is not an object`)
  }
  const name = roadOf(step)
  return {
    instruction: describeStep(step, { legIndex, legCount }),
    distanceMeters: readMeasure(step, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(step, 'duration', 'getRoute', where),
    ...(name ? { name } : {}),
  }
}

/**
 * Maps one OSRM route leg.
 * @param leg - The raw leg.
 * @param legIndex - Index of the leg.
 * @param legCount - How many legs the route has.
 * @param withSteps - Whether steps were requested.
 * @param where - Where it sits in the body, for errors.
 * @returns The leg.
 * @throws {OsrmApiError} When the leg does not have the documented shape.
 */
const toLeg = (
  leg: unknown,
  legIndex: number,
  legCount: number,
  withSteps: boolean,
  where: string,
): RouteLeg => {
  if (!isRecord(leg)) throw invalidOsrmResponse('getRoute', `${where} is not an object`)
  const mapped: RouteLeg = {
    distanceMeters: readMeasure(leg, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(leg, 'duration', 'getRoute', where),
  }
  if (withSteps) {
    if (!Array.isArray(leg.steps)) {
      throw invalidOsrmResponse('getRoute', `${where}.steps is not an array`)
    }
    mapped.steps = leg.steps.map((step: unknown, index) =>
      toStep(step, legIndex, legCount, `${where}.steps[${index}]`),
    )
  }
  return mapped
}

/**
 * Maps one OSRM route.
 * @param route - The raw route.
 * @param withSteps - Whether steps were requested.
 * @param withGeometry - Whether geometry was requested.
 * @param where - Where it sits in the body, for errors.
 * @returns The route.
 * @throws {OsrmApiError} When the route does not have the documented shape.
 */
const toRoute = (
  route: unknown,
  withSteps: boolean,
  withGeometry: boolean,
  where: string,
): Route => {
  if (!isRecord(route)) throw invalidOsrmResponse('getRoute', `${where} is not an object`)
  const { legs } = route
  if (!Array.isArray(legs)) {
    throw invalidOsrmResponse('getRoute', `${where}.legs is not an array`)
  }
  if (withGeometry && typeof route.geometry !== 'string') {
    throw invalidOsrmResponse('getRoute', `${where}.geometry is not an encoded polyline`)
  }
  return {
    distanceMeters: readMeasure(route, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(route, 'duration', 'getRoute', where),
    ...(withGeometry ? { geometry: route.geometry as string } : {}),
    legs: legs.map((leg: unknown, index) =>
      toLeg(leg, index, legs.length, withSteps, `${where}.legs[${index}]`),
    ),
  }
}

/**
 * Reads one table annotation and checks it is `rows` × `columns` of
 * non-negative numbers or `null`.
 * @param value - The raw matrix.
 * @param rows - Expected rows (origins).
 * @param columns - Expected columns (destinations).
 * @param field - The field name, for errors.
 * @returns The matrix.
 * @throws {OsrmApiError} When the matrix does not have that shape.
 */
const readMatrix = (
  value: unknown,
  rows: number,
  columns: number,
  field: string,
): (number | null)[][] => {
  if (!Array.isArray(value) || value.length !== rows) {
    throw invalidOsrmResponse('getDistanceMatrix', `${field} is not ${rows} rows`)
  }
  return value.map((row: unknown, i) => {
    if (!Array.isArray(row) || row.length !== columns) {
      throw invalidOsrmResponse('getDistanceMatrix', `${field}[${i}] is not ${columns} cells`)
    }
    return row.map((cell: unknown, j) => {
      if (cell === null) return null
      if (typeof cell !== 'number' || !Number.isFinite(cell) || cell < 0) {
        throw invalidOsrmResponse(
          'getDistanceMatrix',
          `${field}[${i}][${j}] is not a non-negative number or null`,
        )
      }
      return cell
    })
  })
}

/**
 * A matrix with every cell `null`.
 * @param rows - Rows (origins).
 * @param columns - Columns (destinations).
 * @returns The matrix.
 */
const nullMatrix = (rows: number, columns: number): null[][] =>
  Array.from({ length: rows }, () => Array.from({ length: columns }, () => null))

/**
 * Validates a timeout option.
 * @param value - The requested timeout, or `undefined` for the default.
 * @returns The timeout in milliseconds.
 * @throws {RangeError} When the timeout is not a positive finite number.
 */
const resolveTimeout = (value: number | undefined): number => {
  if (value === undefined) return OSRM_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`timeoutMs must be a positive number of milliseconds, got ${value}`)
  }
  return value
}

/**
 * Resolves the profile path segment for every mode.
 * @param profiles - The configured overrides.
 * @returns The segment for each mode.
 * @throws {RangeError} When an override is not letters, digits, `-` and `_`.
 */
const resolveProfiles = (
  profiles: OsrmDirectionsConfig['profiles'] = {},
): Readonly<Record<TravelMode, string>> => {
  const segmentOf = (mode: TravelMode): string => {
    const profile = profiles[mode] ?? mode
    if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) {
      throw new RangeError(
        `profiles.${mode} must be letters, digits, '-' and '_' only (it becomes a URL path segment).`,
      )
    }
    return profile
  }
  return {
    driving: segmentOf('driving'),
    walking: segmentOf('walking'),
    cycling: segmentOf('cycling'),
  }
}

/**
 * Creates an OSRM directions provider.
 *
 * Configuration that comes from the environment (`OSRM_BASE_URL` and the
 * per-mode `OSRM_<MODE>_BASE_URL`) is read on each request, never here.
 *
 * @param config - Timeout, geometry detail, profile path segments, and `User-Agent`.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When a setting is invalid.
 */
export const createProvider = (config: OsrmDirectionsConfig = {}): DirectionsProvider => {
  const timeoutMs = resolveTimeout(config.timeoutMs)
  const overview = config.overview ?? 'full'
  if (!OVERVIEWS.includes(overview)) {
    throw new RangeError(`overview must be one of ${OVERVIEWS.map((o) => `'${o}'`).join(', ')}`)
  }
  const profiles = resolveProfiles(config.profiles)
  const userAgent = config.userAgent?.trim() || OSRM_DEFAULT_USER_AGENT
  if (/[\r\n]/.test(userAgent)) throw new RangeError('userAgent must be a single line.')

  return {
    name: 'osrm',

    async getRoute(
      origin: GeoPoint,
      destination: GeoPoint,
      options?: DirectionsOptions,
    ): Promise<Route[]> {
      assertGeoPoint(origin, 'origin')
      assertGeoPoint(destination, 'destination')
      assertDirectionsOptions(options)
      const mode = options?.mode ?? DEFAULT_TRAVEL_MODE
      const baseUrl = resolveOsrmBaseUrl(mode)
      const coordinates = [
        formatPoint(origin, 'origin'),
        ...(options?.waypoints ?? []).map((point, index) =>
          formatPoint(point, `waypoints[${index}]`),
        ),
        formatPoint(destination, 'destination'),
      ].join(';')
      const withSteps = options?.steps === true
      const withGeometry = overview !== 'none'
      const query = [
        `alternatives=${options?.alternatives === true}`,
        `steps=${withSteps}`,
        'geometries=polyline',
        `overview=${withGeometry ? overview : 'false'}`,
      ].join('&')

      const body = await requestOsrm(
        'getRoute',
        `${baseUrl}/route/v1/${profiles[mode]}/${coordinates}?${query}`,
        timeoutMs,
        userAgent,
      )
      if (body.code !== 'Ok') return []
      if (!Array.isArray(body.routes)) {
        throw invalidOsrmResponse('getRoute', 'routes is not an array')
      }
      return body.routes.map((route: unknown, index) =>
        toRoute(route, withSteps, withGeometry, `routes[${index}]`),
      )
    },

    async getDistanceMatrix(
      origins: readonly GeoPoint[],
      destinations: readonly GeoPoint[],
      options?: DistanceMatrixOptions,
    ): Promise<DistanceMatrixResult> {
      assertGeoPoints(origins, 'origins')
      assertGeoPoints(destinations, 'destinations')
      assertDistanceMatrixOptions(options)
      const mode = options?.mode ?? DEFAULT_TRAVEL_MODE
      // Resolved even for an empty matrix, so a misconfigured mode surfaces here.
      const baseUrl = resolveOsrmBaseUrl(mode)
      if (origins.length === 0 || destinations.length === 0) {
        return {
          durationsSeconds: origins.map(() => []),
          distancesMeters: origins.map(() => []),
        }
      }
      const coordinates = [
        ...origins.map((point, index) => formatPoint(point, `origins[${index}]`)),
        ...destinations.map((point, index) => formatPoint(point, `destinations[${index}]`)),
      ].join(';')
      const indexes = (from: number, length: number): string =>
        Array.from({ length }, (_value, offset) => String(from + offset)).join(';')
      const query = [
        `sources=${indexes(0, origins.length)}`,
        `destinations=${indexes(origins.length, destinations.length)}`,
        'annotations=duration,distance',
      ].join('&')

      const body = await requestOsrm(
        'getDistanceMatrix',
        `${baseUrl}/table/v1/${profiles[mode]}/${coordinates}?${query}`,
        timeoutMs,
        userAgent,
      )
      if (body.code !== 'Ok') {
        return {
          durationsSeconds: nullMatrix(origins.length, destinations.length),
          distancesMeters: nullMatrix(origins.length, destinations.length),
        }
      }
      return {
        durationsSeconds: readMatrix(
          body.durations,
          origins.length,
          destinations.length,
          'durations',
        ),
        distancesMeters: readMatrix(
          body.distances,
          origins.length,
          destinations.length,
          'distances',
        ),
      }
    },
  }
}

/**
 * The default OSRM directions provider: full geometry, mode-named profiles,
 * 10 s timeout. Bond it with `setProvider(provider)`.
 */
export const provider: DirectionsProvider = createProvider()
