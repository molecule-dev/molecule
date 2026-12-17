/**
 * Input validation shared by the core and every directions bond, so a bad
 * coordinate or option is refused with the same 400 error whichever provider
 * is bonded — before anything reaches a vendor URL.
 *
 * @module
 */

import type { DirectionsOptions, DistanceMatrixOptions, GeoPoint, TravelMode } from './types.js'

/** Every supported travel mode. */
export const TRAVEL_MODES: readonly TravelMode[] = ['driving', 'walking', 'cycling']

/** The travel mode used when a call does not name one. */
export const DEFAULT_TRAVEL_MODE: TravelMode = 'driving'

/** `errorKey` of the 400 error for a point that is not a valid `{ lat, lng }`. */
export const INVALID_POINT_ERROR_KEY = 'directions.error.invalidPoint'

/** `errorKey` of the 400 error for an invalid option (an unknown mode, a non-boolean flag). */
export const INVALID_OPTIONS_ERROR_KEY = 'directions.error.invalidOptions'

/** `errorKey` of the 400 error for a request with more points than the provider accepts. */
export const TOO_MANY_POINTS_ERROR_KEY = 'directions.error.tooManyPoints'

/**
 * A caller-input error: tagged with `statusCode: 400` and an `errorKey`, so
 * the API error middleware answers 400 with the message instead of a generic 500.
 */
export type DirectionsInputError = Error & { statusCode: 400; errorKey: string }

/**
 * Builds a caller-input error (400). Bonds use it for their own limits too
 * (e.g. the most points one vendor request may carry).
 *
 * @param message - What is wrong with the input and how to fix it. Never include coordinates: they are personal data.
 * @param errorKey - One of the `*_ERROR_KEY` constants.
 * @param kind - `TypeError` for a wrong type or shape, `RangeError` for a value out of range.
 * @returns The tagged error, ready to throw.
 */
export const directionsInputError = (
  message: string,
  errorKey: string,
  kind: 'TypeError' | 'RangeError' = 'TypeError',
): DirectionsInputError => {
  const error = kind === 'RangeError' ? new RangeError(message) : new TypeError(message)
  return Object.assign(error, { statusCode: 400 as const, errorKey })
}

/**
 * Whether a value is a non-null, non-array object.
 * @param value - The value to check.
 * @returns `true` for a plain object.
 */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Names the usual fix when a point has the wrong shape — the bugs this
 * catches are the common ones: GeoJSON `[lng, lat]` arrays and
 * `latitude` / `longitude` / `lon` field names.
 * @param value - The rejected point.
 * @returns A hint starting with ` — `, or `''` when there is none.
 */
const shapeHint = (value: unknown): string => {
  if (Array.isArray(value)) {
    return ' — it is an array; turn a GeoJSON [lng, lat] pair into { lat: pair[1], lng: pair[0] }'
  }
  if (isObject(value)) {
    if ('latitude' in value || 'longitude' in value)
      return ' — rename latitude/longitude to lat/lng'
    if ('lon' in value || 'long' in value) return ' — rename lon to lng'
  }
  return ''
}

/**
 * Checks one coordinate of a point.
 * @param value - The coordinate.
 * @param name - Its label for the message (e.g. `'origin.lat'`).
 * @param limit - The largest absolute value allowed (90 for latitude, 180 for longitude).
 * @param hint - The point's shape hint.
 * @throws {TypeError} When the coordinate is missing or not a number (400).
 * @throws {RangeError} When it is not finite or out of range (400).
 */
const checkCoordinate = (value: unknown, name: string, limit: number, hint: string): void => {
  if (value === undefined) {
    throw directionsInputError(`${name} is missing${hint}.`, INVALID_POINT_ERROR_KEY)
  }
  if (typeof value === 'string') {
    throw directionsInputError(
      `${name} must be a number, not a string — convert query and form values with Number() first.`,
      INVALID_POINT_ERROR_KEY,
    )
  }
  if (typeof value !== 'number') {
    throw directionsInputError(`${name} must be a number${hint}.`, INVALID_POINT_ERROR_KEY)
  }
  if (!Number.isFinite(value)) {
    throw directionsInputError(
      `${name} must be a finite number.`,
      INVALID_POINT_ERROR_KEY,
      'RangeError',
    )
  }
  if (value < -limit || value > limit) {
    const swapped = limit === 90 && Math.abs(value) <= 180 ? ' — lat and lng may be swapped' : ''
    throw directionsInputError(
      `${name} must be from -${limit} to ${limit}${swapped}.`,
      INVALID_POINT_ERROR_KEY,
      'RangeError',
    )
  }
}

/**
 * Whether a value is a valid `GeoPoint`: an object whose `lat` is a finite
 * number from -90 to 90 and whose `lng` is a finite number from -180 to 180.
 *
 * @param value - The value to check.
 * @returns `true` for a valid point.
 */
export const isGeoPoint = (value: unknown): value is GeoPoint =>
  isObject(value) &&
  typeof value.lat === 'number' &&
  typeof value.lng === 'number' &&
  Number.isFinite(value.lat) &&
  Number.isFinite(value.lng) &&
  Math.abs(value.lat) <= 90 &&
  Math.abs(value.lng) <= 180

/**
 * Asserts that a value is a valid `GeoPoint`. The message names the field and
 * the fix, never the coordinate values (locations are personal data).
 *
 * @param value - The value to check.
 * @param label - What the point is, for the message (e.g. `'origin'`, `'waypoints[2]'`).
 * @throws {TypeError} When the value is not a `{ lat, lng }` object of numbers (400, `directions.error.invalidPoint`).
 * @throws {RangeError} When a coordinate is not finite or out of range (400, `directions.error.invalidPoint`).
 */
export function assertGeoPoint(value: unknown, label = 'point'): asserts value is GeoPoint {
  const hint = shapeHint(value)
  if (!isObject(value)) {
    throw directionsInputError(
      `${label} must be a { lat, lng } object${hint}.`,
      INVALID_POINT_ERROR_KEY,
    )
  }
  checkCoordinate(value.lat, `${label}.lat`, 90, hint)
  checkCoordinate(value.lng, `${label}.lng`, 180, hint)
}

/**
 * Asserts that a value is an array of valid `GeoPoint`s.
 *
 * @param value - The value to check.
 * @param label - What the list is, for the message (e.g. `'origins'`).
 * @throws {TypeError} When the value is not an array, or an entry is not a point (400).
 * @throws {RangeError} When an entry has a coordinate out of range (400).
 */
export function assertGeoPoints(
  value: unknown,
  label = 'points',
): asserts value is readonly GeoPoint[] {
  if (!Array.isArray(value)) {
    throw directionsInputError(
      `${label} must be an array of { lat, lng } points.`,
      INVALID_POINT_ERROR_KEY,
    )
  }
  value.forEach((point: unknown, index) => assertGeoPoint(point, `${label}[${index}]`))
}

/**
 * Whether a value is a supported travel mode.
 *
 * @param value - The value to check.
 * @returns `true` for `'driving'`, `'walking'` or `'cycling'`.
 */
export const isTravelMode = (value: unknown): value is TravelMode =>
  typeof value === 'string' && (TRAVEL_MODES as readonly string[]).includes(value)

/**
 * Asserts that an optional `mode` is a supported travel mode.
 * @param mode - The mode, or `undefined` for the default.
 * @throws {TypeError} When it is anything else (400, `directions.error.invalidOptions`).
 */
const assertOptionalMode = (mode: unknown): void => {
  if (mode !== undefined && !isTravelMode(mode)) {
    throw directionsInputError(
      `mode must be one of ${TRAVEL_MODES.map((m) => `'${m}'`).join(', ')}.`,
      INVALID_OPTIONS_ERROR_KEY,
    )
  }
}

/**
 * Asserts that an optional flag is a boolean.
 * @param value - The flag, or `undefined` for the default.
 * @param name - The option name, for the message.
 * @throws {TypeError} When it is anything else (400, `directions.error.invalidOptions`).
 */
const assertOptionalBoolean = (value: unknown, name: string): void => {
  if (value !== undefined && typeof value !== 'boolean') {
    throw directionsInputError(
      `${name} must be true or false — convert query values such as 'true' before passing them.`,
      INVALID_OPTIONS_ERROR_KEY,
    )
  }
}

/**
 * Asserts that `getRoute()` options are valid: a known `mode`, boolean
 * `alternatives` / `steps`, and valid `waypoints`.
 *
 * @param options - The options, or `undefined`.
 * @throws {TypeError} When an option has the wrong type or an unknown mode (400).
 * @throws {RangeError} When a waypoint has a coordinate out of range (400).
 */
export function assertDirectionsOptions(
  options: unknown,
): asserts options is DirectionsOptions | undefined {
  if (options === undefined) return
  if (!isObject(options)) {
    throw directionsInputError('options must be an object.', INVALID_OPTIONS_ERROR_KEY)
  }
  assertOptionalMode(options.mode)
  assertOptionalBoolean(options.alternatives, 'alternatives')
  assertOptionalBoolean(options.steps, 'steps')
  if (options.waypoints !== undefined) assertGeoPoints(options.waypoints, 'waypoints')
}

/**
 * Asserts that `getDistanceMatrix()` options are valid: a known `mode`.
 *
 * @param options - The options, or `undefined`.
 * @throws {TypeError} When an option has the wrong type or an unknown mode (400).
 */
export function assertDistanceMatrixOptions(
  options: unknown,
): asserts options is DistanceMatrixOptions | undefined {
  if (options === undefined) return
  if (!isObject(options)) {
    throw directionsInputError('options must be an object.', INVALID_OPTIONS_ERROR_KEY)
  }
  assertOptionalMode(options.mode)
}
