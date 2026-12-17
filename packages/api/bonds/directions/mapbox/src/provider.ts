/**
 * Mapbox implementation of `DirectionsProvider`: routes from the Directions
 * API v5 and travel-time / distance matrices from the Matrix API v1.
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
  directionsInputError,
  TOO_MANY_POINTS_ERROR_KEY,
} from '@molecule/api-directions'

import type { MapboxOperation } from './client.js'
import {
  invalidMapboxResponse,
  isRecord,
  MAPBOX_TIMEOUT_MS,
  requestMapbox,
  requireMapboxAccessToken,
} from './client.js'
import type { MapboxDirectionsConfig, MapboxOverview } from './types.js'

/** The most points (origin, waypoints and destination) one Directions request may carry. */
export const MAPBOX_DIRECTIONS_MAX_POINTS = 25

/** The most points (origins plus destinations) one Matrix request may carry. */
export const MAPBOX_MATRIX_MAX_POINTS = 25

/** The most points one Matrix request may carry with the `driving-traffic` profile (`traffic: true`). */
export const MAPBOX_MATRIX_MAX_POINTS_TRAFFIC = 10

/** Every supported geometry detail level. */
const OVERVIEWS: readonly MapboxOverview[] = ['full', 'simplified', 'none']

/**
 * Formats one coordinate for a Mapbox URL: at most 6 decimals (about 0.1 m)
 * and never exponent notation (`String(1e-7)` is `'1e-7'`).
 * @param value - A validated, finite coordinate.
 * @returns The coordinate as plain decimal digits.
 */
const formatCoordinate = (value: number): string => String(Number(value.toFixed(6)))

/**
 * Validates a point where it enters the URL and formats it as Mapbox's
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
 * @throws {MapboxDirectionsApiError} When the field is not a non-negative finite number.
 */
const readMeasure = (
  source: Record<string, unknown>,
  field: string,
  operation: MapboxOperation,
  where: string,
): number => {
  const value = source[field]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidMapboxResponse(operation, `${where}.${field} is not a non-negative number`)
  }
  return value
}

/**
 * Maps one Mapbox step.
 * @param step - The raw step.
 * @param where - Where it sits in the body, for errors.
 * @returns The step.
 * @throws {MapboxDirectionsApiError} When the step does not have the documented shape.
 */
const toStep = (step: unknown, where: string): RouteStep => {
  if (!isRecord(step)) throw invalidMapboxResponse('getRoute', `${where} is not an object`)
  const instruction = isRecord(step.maneuver) ? step.maneuver.instruction : undefined
  if (typeof instruction !== 'string') {
    throw invalidMapboxResponse('getRoute', `${where}.maneuver.instruction is not a string`)
  }
  const name =
    (typeof step.name === 'string' && step.name.trim()) ||
    (typeof step.ref === 'string' && step.ref.trim()) ||
    undefined
  return {
    instruction,
    distanceMeters: readMeasure(step, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(step, 'duration', 'getRoute', where),
    ...(name ? { name } : {}),
  }
}

/**
 * Maps one Mapbox route leg.
 * @param leg - The raw leg.
 * @param withSteps - Whether steps were requested.
 * @param where - Where it sits in the body, for errors.
 * @returns The leg.
 * @throws {MapboxDirectionsApiError} When the leg does not have the documented shape.
 */
const toLeg = (leg: unknown, withSteps: boolean, where: string): RouteLeg => {
  if (!isRecord(leg)) throw invalidMapboxResponse('getRoute', `${where} is not an object`)
  const mapped: RouteLeg = {
    distanceMeters: readMeasure(leg, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(leg, 'duration', 'getRoute', where),
  }
  if (withSteps) {
    if (!Array.isArray(leg.steps)) {
      throw invalidMapboxResponse('getRoute', `${where}.steps is not an array`)
    }
    mapped.steps = leg.steps.map((step: unknown, index) => toStep(step, `${where}.steps[${index}]`))
  }
  return mapped
}

/**
 * Maps one Mapbox route.
 * @param route - The raw route.
 * @param withSteps - Whether steps were requested.
 * @param withGeometry - Whether geometry was requested.
 * @param where - Where it sits in the body, for errors.
 * @returns The route.
 * @throws {MapboxDirectionsApiError} When the route does not have the documented shape.
 */
const toRoute = (
  route: unknown,
  withSteps: boolean,
  withGeometry: boolean,
  where: string,
): Route => {
  if (!isRecord(route)) throw invalidMapboxResponse('getRoute', `${where} is not an object`)
  if (!Array.isArray(route.legs)) {
    throw invalidMapboxResponse('getRoute', `${where}.legs is not an array`)
  }
  if (withGeometry && typeof route.geometry !== 'string') {
    throw invalidMapboxResponse('getRoute', `${where}.geometry is not an encoded polyline`)
  }
  return {
    distanceMeters: readMeasure(route, 'distance', 'getRoute', where),
    durationSeconds: readMeasure(route, 'duration', 'getRoute', where),
    ...(withGeometry ? { geometry: route.geometry as string } : {}),
    legs: route.legs.map((leg: unknown, index) => toLeg(leg, withSteps, `${where}.legs[${index}]`)),
  }
}

/**
 * Reads one matrix annotation and checks it is `rows` × `columns` of
 * non-negative numbers or `null`.
 * @param value - The raw matrix.
 * @param rows - Expected rows (origins).
 * @param columns - Expected columns (destinations).
 * @param field - The field name, for errors.
 * @returns The matrix.
 * @throws {MapboxDirectionsApiError} When the matrix does not have that shape.
 */
const readMatrix = (
  value: unknown,
  rows: number,
  columns: number,
  field: string,
): (number | null)[][] => {
  if (!Array.isArray(value) || value.length !== rows) {
    throw invalidMapboxResponse('getDistanceMatrix', `${field} is not ${rows} rows`)
  }
  return value.map((row: unknown, i) => {
    if (!Array.isArray(row) || row.length !== columns) {
      throw invalidMapboxResponse('getDistanceMatrix', `${field}[${i}] is not ${columns} cells`)
    }
    return row.map((cell: unknown, j) => {
      if (cell === null) return null
      if (typeof cell !== 'number' || !Number.isFinite(cell) || cell < 0) {
        throw invalidMapboxResponse(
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
  if (value === undefined) return MAPBOX_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`timeoutMs must be a positive number of milliseconds, got ${value}`)
  }
  return value
}

/**
 * Creates a Mapbox directions provider.
 *
 * Configuration that comes from the environment (`MAPBOX_ACCESS_TOKEN`,
 * `MAPBOX_BASE_URL`) is read on each request, never here.
 *
 * @param config - Timeout, geometry detail, and traffic-aware driving.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When `timeoutMs` is not positive or `overview` is unknown.
 */
export const createProvider = (config: MapboxDirectionsConfig = {}): DirectionsProvider => {
  const timeoutMs = resolveTimeout(config.timeoutMs)
  const overview = config.overview ?? 'full'
  if (!OVERVIEWS.includes(overview)) {
    throw new RangeError(`overview must be one of ${OVERVIEWS.map((o) => `'${o}'`).join(', ')}`)
  }
  const traffic = config.traffic === true

  const profileOf = (mode: TravelMode): string =>
    mode === 'driving' && traffic ? 'driving-traffic' : mode

  return {
    name: 'mapbox',

    async getRoute(
      origin: GeoPoint,
      destination: GeoPoint,
      options?: DirectionsOptions,
    ): Promise<Route[]> {
      assertGeoPoint(origin, 'origin')
      assertGeoPoint(destination, 'destination')
      assertDirectionsOptions(options)
      const waypoints = options?.waypoints ?? []
      const count = waypoints.length + 2
      if (count > MAPBOX_DIRECTIONS_MAX_POINTS) {
        throw directionsInputError(
          `Mapbox routes through at most ${MAPBOX_DIRECTIONS_MAX_POINTS} points (origin, ` +
            `waypoints and destination); this request has ${count}.`,
          TOO_MANY_POINTS_ERROR_KEY,
          'RangeError',
        )
      }
      const coordinates = [
        formatPoint(origin, 'origin'),
        ...waypoints.map((point, index) => formatPoint(point, `waypoints[${index}]`)),
        formatPoint(destination, 'destination'),
      ].join(';')
      const withSteps = options?.steps === true
      const withGeometry = overview !== 'none'
      const profile = profileOf(options?.mode ?? DEFAULT_TRAVEL_MODE)

      const body = await requestMapbox(
        'getRoute',
        `/directions/v5/mapbox/${profile}/${coordinates}`,
        [
          ['alternatives', String(options?.alternatives === true)],
          ['geometries', 'polyline'],
          ['overview', withGeometry ? overview : 'false'],
          ['steps', String(withSteps)],
        ],
        timeoutMs,
      )
      if (body.code !== 'Ok') return []
      if (!Array.isArray(body.routes)) {
        throw invalidMapboxResponse('getRoute', 'routes is not an array')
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
      const profile = profileOf(options?.mode ?? DEFAULT_TRAVEL_MODE)
      const limit =
        profile === 'driving-traffic' ? MAPBOX_MATRIX_MAX_POINTS_TRAFFIC : MAPBOX_MATRIX_MAX_POINTS
      const count = origins.length + destinations.length
      if (count > limit) {
        throw directionsInputError(
          `A Mapbox ${profile} distance matrix takes at most ${limit} points (origins plus ` +
            `destinations); this request has ${count}. Split it into smaller matrices.`,
          TOO_MANY_POINTS_ERROR_KEY,
          'RangeError',
        )
      }
      if (origins.length === 0 || destinations.length === 0) {
        // Nothing to ask Mapbox, but a missing token still surfaces here.
        requireMapboxAccessToken()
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

      const body = await requestMapbox(
        'getDistanceMatrix',
        `/directions-matrix/v1/mapbox/${profile}/${coordinates}`,
        [
          ['sources', indexes(0, origins.length)],
          ['destinations', indexes(origins.length, destinations.length)],
          ['annotations', 'duration,distance'],
        ],
        timeoutMs,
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
 * The default Mapbox directions provider: full geometry, no traffic, 10 s
 * timeout. Bond it with `setProvider(provider)`.
 */
export const provider: DirectionsProvider = createProvider()
