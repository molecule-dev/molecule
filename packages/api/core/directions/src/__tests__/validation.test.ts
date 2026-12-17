/**
 * Tests for the shared input validation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  assertDirectionsOptions,
  assertDistanceMatrixOptions,
  assertGeoPoint,
  assertGeoPoints,
  DEFAULT_TRAVEL_MODE,
  directionsInputError,
  INVALID_OPTIONS_ERROR_KEY,
  INVALID_POINT_ERROR_KEY,
  isGeoPoint,
  isTravelMode,
  TOO_MANY_POINTS_ERROR_KEY,
  TRAVEL_MODES,
} from '../validation.js'

/**
 * Captures what a function throws.
 * @param fn - The function expected to throw.
 * @returns The thrown value.
 */
const thrown = (fn: () => void): Error & { statusCode?: number; errorKey?: string } => {
  try {
    fn()
  } catch (error) {
    return error as Error & { statusCode?: number; errorKey?: string }
  }
  throw new Error('expected a throw')
}

describe('isGeoPoint', () => {
  it('accepts valid points, including the bounds and extra fields', () => {
    expect(isGeoPoint({ lat: 37.7749, lng: -122.4194 })).toBe(true)
    expect(isGeoPoint({ lat: -90, lng: -180 })).toBe(true)
    expect(isGeoPoint({ lat: 90, lng: 180 })).toBe(true)
    expect(isGeoPoint({ lat: 0, lng: 0, name: 'Null Island' })).toBe(true)
  })

  it.each([
    ['null', null],
    ['a number', 42],
    ['an array', [-122.4, 37.7]],
    ['a string latitude', { lat: '37.7', lng: -122.4 }],
    ['NaN', { lat: Number.NaN, lng: 0 }],
    ['Infinity', { lat: 0, lng: Number.POSITIVE_INFINITY }],
    ['latitude past 90', { lat: 90.0001, lng: 0 }],
    ['longitude past -180', { lat: 0, lng: -180.0001 }],
    ['latitude/longitude names', { latitude: 1, longitude: 2 }],
  ])('rejects %s', (_label, value) => {
    expect(isGeoPoint(value)).toBe(false)
  })
})

describe('assertGeoPoint', () => {
  it('passes valid points', () => {
    expect(() => assertGeoPoint({ lat: 1, lng: 2 }, 'origin')).not.toThrow()
  })

  it('tags every rejection as a 400 with the invalid-point key', () => {
    const error = thrown(() => assertGeoPoint({ lat: 100, lng: 0 }, 'origin'))
    expect(error).toBeInstanceOf(RangeError)
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe(INVALID_POINT_ERROR_KEY)
  })

  it('names the field and never echoes the coordinate', () => {
    const error = thrown(() => assertGeoPoint({ lat: 12.3456, lng: 181.2345 }, 'destination'))
    expect(error.message).toBe('destination.lng must be from -180 to 180.')
    expect(error.message).not.toContain('181')
  })

  it('suggests a swap when a latitude looks like a longitude', () => {
    expect(thrown(() => assertGeoPoint({ lat: -122.4, lng: 37.7 }, 'origin')).message).toBe(
      'origin.lat must be from -90 to 90 — lat and lng may be swapped.',
    )
    expect(thrown(() => assertGeoPoint({ lat: 500, lng: 0 }, 'origin')).message).toBe(
      'origin.lat must be from -90 to 90.',
    )
  })

  it('names the fix for the common wrong shapes', () => {
    expect(thrown(() => assertGeoPoint([-122.4, 37.7], 'origin')).message).toMatch(
      /it is an array; turn a GeoJSON \[lng, lat\] pair into \{ lat: pair\[1\], lng: pair\[0\] \}/,
    )
    expect(thrown(() => assertGeoPoint({ latitude: 1, longitude: 2 }, 'origin')).message).toBe(
      'origin.lat is missing — rename latitude/longitude to lat/lng.',
    )
    expect(thrown(() => assertGeoPoint({ lat: 1, lon: 2 }, 'origin')).message).toBe(
      'origin.lng is missing — rename lon to lng.',
    )
    expect(thrown(() => assertGeoPoint({ lat: '1', lng: 2 }, 'origin')).message).toMatch(
      /origin\.lat must be a number, not a string — convert query and form values with Number\(\) first/,
    )
    expect(thrown(() => assertGeoPoint({ lat: 1, lng: null }, 'origin')).message).toBe(
      'origin.lng must be a number.',
    )
    expect(thrown(() => assertGeoPoint(undefined)).message).toBe(
      'point must be a { lat, lng } object.',
    )
  })

  it('rejects non-finite coordinates as RangeErrors', () => {
    const error = thrown(() => assertGeoPoint({ lat: Number.NaN, lng: 0 }, 'origin'))
    expect(error).toBeInstanceOf(RangeError)
    expect(error.message).toBe('origin.lat must be a finite number.')
  })
})

describe('assertGeoPoints', () => {
  it('labels the failing entry by index', () => {
    expect(
      thrown(() =>
        assertGeoPoints(
          [
            { lat: 1, lng: 1 },
            { lat: 1, lng: 999 },
          ],
          'origins',
        ),
      ).message,
    ).toBe('origins[1].lng must be from -180 to 180.')
  })

  it('rejects a non-array', () => {
    const error = thrown(() => assertGeoPoints({ lat: 1, lng: 1 }, 'origins'))
    expect(error).toBeInstanceOf(TypeError)
    expect(error.errorKey).toBe(INVALID_POINT_ERROR_KEY)
  })
})

describe('travel modes', () => {
  it('lists the supported modes and defaults to driving', () => {
    expect(TRAVEL_MODES).toEqual(['driving', 'walking', 'cycling'])
    expect(DEFAULT_TRAVEL_MODE).toBe('driving')
    expect(isTravelMode('cycling')).toBe(true)
    expect(isTravelMode('transit')).toBe(false)
    expect(isTravelMode(undefined)).toBe(false)
  })
})

describe('assertDirectionsOptions', () => {
  it('accepts undefined and valid options', () => {
    expect(() => assertDirectionsOptions(undefined)).not.toThrow()
    expect(() =>
      assertDirectionsOptions({
        mode: 'walking',
        alternatives: true,
        steps: false,
        waypoints: [{ lat: 1, lng: 1 }],
      }),
    ).not.toThrow()
  })

  it('rejects an unknown mode with the invalid-options key', () => {
    const error = thrown(() => assertDirectionsOptions({ mode: 'transit' }))
    expect(error.message).toBe("mode must be one of 'driving', 'walking', 'cycling'.")
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe(INVALID_OPTIONS_ERROR_KEY)
  })

  it('rejects string flags from query strings', () => {
    expect(thrown(() => assertDirectionsOptions({ steps: 'true' })).message).toMatch(
      /^steps must be true or false/,
    )
    expect(thrown(() => assertDirectionsOptions({ alternatives: 1 })).message).toMatch(
      /^alternatives must be true or false/,
    )
  })

  it('validates waypoints', () => {
    expect(
      thrown(() =>
        assertDirectionsOptions({
          waypoints: [
            { lat: 1, lng: 1 },
            { lat: 95, lng: 0 },
          ],
        }),
      ).message,
    ).toBe('waypoints[1].lat must be from -90 to 90 — lat and lng may be swapped.')
    expect(thrown(() => assertDirectionsOptions({ waypoints: 'a;b' })).errorKey).toBe(
      INVALID_POINT_ERROR_KEY,
    )
  })

  it('rejects non-object options', () => {
    expect(thrown(() => assertDirectionsOptions('driving')).errorKey).toBe(
      INVALID_OPTIONS_ERROR_KEY,
    )
  })
})

describe('assertDistanceMatrixOptions', () => {
  it('accepts undefined and a known mode, rejects the rest', () => {
    expect(() => assertDistanceMatrixOptions(undefined)).not.toThrow()
    expect(() => assertDistanceMatrixOptions({ mode: 'cycling' })).not.toThrow()
    expect(thrown(() => assertDistanceMatrixOptions({ mode: 'flying' })).errorKey).toBe(
      INVALID_OPTIONS_ERROR_KEY,
    )
    expect(thrown(() => assertDistanceMatrixOptions(null)).errorKey).toBe(INVALID_OPTIONS_ERROR_KEY)
  })
})

describe('directionsInputError', () => {
  it('builds tagged TypeErrors and RangeErrors', () => {
    const typeError = directionsInputError('bad', INVALID_OPTIONS_ERROR_KEY)
    expect(typeError).toBeInstanceOf(TypeError)
    expect(typeError).toMatchObject({ statusCode: 400, errorKey: INVALID_OPTIONS_ERROR_KEY })
    const rangeError = directionsInputError('too many', TOO_MANY_POINTS_ERROR_KEY, 'RangeError')
    expect(rangeError).toBeInstanceOf(RangeError)
    expect(rangeError.errorKey).toBe('directions.error.tooManyPoints')
  })
})
