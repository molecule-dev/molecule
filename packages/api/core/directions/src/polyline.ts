/**
 * Encoded polyline helpers — the compact string format `Route.geometry` uses
 * (Google's polyline algorithm), so a route can be drawn without a
 * third-party decoder.
 *
 * @module
 */

import type { GeoPoint } from './types.js'
import { assertGeoPoints } from './validation.js'

/** The precision (decimal places) every bond returns `Route.geometry` at. */
export const POLYLINE_PRECISION = 5

/**
 * The most 5-bit chunks one value may take. Precision 10 needs at most 9 for
 * a longitude; anything longer is a malformed (or hostile) string.
 */
const MAX_CHUNKS = 12

/**
 * Validates a precision and returns its scale factor.
 * @param precision - Decimal places, an integer from 0 to 10.
 * @returns `10 ** precision`.
 * @throws {RangeError} When the precision is not an integer from 0 to 10.
 */
const scaleOf = (precision: number): number => {
  if (!Number.isInteger(precision) || precision < 0 || precision > 10) {
    throw new RangeError('Polyline precision must be an integer from 0 to 10.')
  }
  return 10 ** precision
}

/**
 * Rounds half away from zero, as the reference encoders do (`Math.round`
 * rounds -0.5 toward zero, which would encode negative halves differently).
 * @param value - The scaled coordinate.
 * @returns The rounded integer.
 */
const roundHalfAwayFromZero = (value: number): number =>
  Math.sign(value) * Math.round(Math.abs(value))

/**
 * Encodes one signed integer delta.
 * @param value - The delta.
 * @returns Its encoded characters.
 */
const encodeValue = (value: number): string => {
  // Zig-zag encoding with arithmetic, not bitwise operators, so high
  // precisions do not overflow 32-bit integers.
  let rest = value < 0 ? -2 * value - 1 : 2 * value
  let encoded = ''
  while (rest >= 0x20) {
    encoded += String.fromCharCode((0x20 | (rest % 0x20)) + 63)
    rest = Math.floor(rest / 0x20)
  }
  return encoded + String.fromCharCode(rest + 63)
}

/**
 * Encodes points as a polyline string.
 *
 * @param points - The points, in order.
 * @param precision - Decimal places to keep; defaults to `POLYLINE_PRECISION` (5).
 * @returns The encoded polyline (`''` for no points).
 * @throws {TypeError | RangeError} When a point is not a valid `{ lat, lng }` (400).
 * @throws {RangeError} When the precision is not an integer from 0 to 10.
 */
export const encodePolyline = (
  points: readonly GeoPoint[],
  precision: number = POLYLINE_PRECISION,
): string => {
  assertGeoPoints(points, 'points')
  const scale = scaleOf(precision)
  let previousLat = 0
  let previousLng = 0
  let encoded = ''
  for (const point of points) {
    const lat = roundHalfAwayFromZero(point.lat * scale)
    const lng = roundHalfAwayFromZero(point.lng * scale)
    encoded += encodeValue(lat - previousLat) + encodeValue(lng - previousLng)
    previousLat = lat
    previousLng = lng
  }
  return encoded
}

/**
 * Decodes a polyline string into points — e.g. `Route.geometry` into the
 * `{ lat, lng }` list a map library draws.
 *
 * @example
 * ```typescript
 * const [route] = await getRoute(origin, destination)
 * const path = route?.geometry ? decodePolyline(route.geometry) : []
 * // Leaflet: L.polyline(path.map(({ lat, lng }) => [lat, lng]))
 * // GeoJSON: { type: 'LineString', coordinates: path.map(({ lat, lng }) => [lng, lat]) }
 * ```
 *
 * @param encoded - The encoded polyline.
 * @param precision - Decimal places it was encoded with; defaults to `POLYLINE_PRECISION` (5).
 * @returns The points, in order (`[]` for `''`).
 * @throws {TypeError} When the string is not a well-formed polyline.
 * @throws {RangeError} When the precision is not an integer from 0 to 10.
 */
export const decodePolyline = (
  encoded: string,
  precision: number = POLYLINE_PRECISION,
): GeoPoint[] => {
  if (typeof encoded !== 'string') {
    throw new TypeError('decodePolyline() takes an encoded polyline string.')
  }
  const scale = scaleOf(precision)
  let index = 0

  const nextValue = (): number => {
    let result = 0
    let multiplier = 1
    for (let chunks = 1; ; chunks += 1) {
      if (index >= encoded.length) {
        throw new TypeError('Malformed polyline: it ends partway through a point.')
      }
      const chunk = encoded.charCodeAt(index) - 63
      if (chunk < 0 || chunk > 0x3f) {
        throw new TypeError(`Malformed polyline: invalid character at position ${index}.`)
      }
      index += 1
      result += (chunk & 0x1f) * multiplier
      if (chunk < 0x20) break
      if (chunks >= MAX_CHUNKS) {
        throw new TypeError('Malformed polyline: a value is too long.')
      }
      multiplier *= 0x20
    }
    return result % 2 === 1 ? -(result + 1) / 2 : result / 2
  }

  const points: GeoPoint[] = []
  let lat = 0
  let lng = 0
  while (index < encoded.length) {
    lat += nextValue()
    lng += nextValue()
    points.push({ lat: lat / scale, lng: lng / scale })
  }
  return points
}
