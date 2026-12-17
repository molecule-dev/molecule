/**
 * Tests for the encoded polyline helpers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { decodePolyline, encodePolyline, POLYLINE_PRECISION } from '../polyline.js'

/** The worked example from Google's polyline algorithm documentation. */
const GOOGLE_POINTS = [
  { lat: 38.5, lng: -120.2 },
  { lat: 40.7, lng: -120.95 },
  { lat: 43.252, lng: -126.453 },
]
const GOOGLE_ENCODED = '_p~iF~ps|U_ulLnnqC_mqNvxq`@'

describe('polyline helpers', () => {
  it('defaults to precision 5', () => {
    expect(POLYLINE_PRECISION).toBe(5)
  })

  it("encodes Google's reference example", () => {
    expect(encodePolyline(GOOGLE_POINTS)).toBe(GOOGLE_ENCODED)
  })

  it("decodes Google's reference example", () => {
    expect(decodePolyline(GOOGLE_ENCODED)).toEqual(GOOGLE_POINTS)
  })

  it('round-trips points at precision 6', () => {
    const points = [
      { lat: 37.774929, lng: -122.419416 },
      { lat: -33.868819, lng: 151.209295 },
      { lat: 0, lng: 0 },
      { lat: -90, lng: 180 },
    ]
    const encoded = encodePolyline(points, 6)
    expect(decodePolyline(encoded, 6)).toEqual(points)
    // Decoding at the wrong precision scales every point by 10.
    expect(decodePolyline(encoded, 5)[0]?.lat).toBeCloseTo(377.74929, 5)
  })

  it('rounds halves away from zero, like the reference encoders', () => {
    // Exact binary halves at precision 0: Math.round(-0.5) would give -0.
    expect(encodePolyline([{ lat: 0.5, lng: -0.5 }], 0)).toBe(
      encodePolyline([{ lat: 1, lng: -1 }], 0),
    )
    expect(decodePolyline(encodePolyline([{ lat: 2.5, lng: -2.5 }], 0), 0)).toEqual([
      { lat: 3, lng: -3 },
    ])
  })

  it('handles empty input', () => {
    expect(encodePolyline([])).toBe('')
    expect(decodePolyline('')).toEqual([])
  })

  it('refuses invalid points with the shared 400 error', () => {
    expect(() => encodePolyline([{ lat: 91, lng: 0 }])).toThrow(
      expect.objectContaining({ statusCode: 400, errorKey: 'directions.error.invalidPoint' }),
    )
  })

  it('refuses malformed polylines', () => {
    // Truncated in the middle of a value.
    expect(() => decodePolyline(GOOGLE_ENCODED.slice(0, 3))).toThrow(/ends partway/)
    // A latitude with no longitude.
    expect(() => decodePolyline('_p~iF')).toThrow(/ends partway/)
    // A character below '?' (63).
    expect(() => decodePolyline('_p~iF ps|U')).toThrow(/invalid character at position 5/)
    // An endless continuation run.
    expect(() => decodePolyline('~'.repeat(40))).toThrow(/too long/)
    expect(() => decodePolyline(42 as unknown as string)).toThrow(TypeError)
  })

  it('refuses unsupported precisions', () => {
    expect(() => decodePolyline(GOOGLE_ENCODED, 11)).toThrow(RangeError)
    expect(() => encodePolyline(GOOGLE_POINTS, 2.5)).toThrow(RangeError)
    expect(() => encodePolyline(GOOGLE_POINTS, -1)).toThrow(RangeError)
  })
})
