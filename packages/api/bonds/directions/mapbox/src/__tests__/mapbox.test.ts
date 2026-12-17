/**
 * Tests for the Mapbox directions provider and its HTTP client.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  decodePolyline,
  getDistanceMatrix,
  getRoute,
  setProvider,
} from '@molecule/api-directions'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  createProvider,
  directionsMapboxSecretDefinitions,
  MAPBOX_DEFAULT_BASE_URL,
  MAPBOX_DIRECTIONS_MAX_POINTS,
  MAPBOX_MATRIX_MAX_POINTS,
  MAPBOX_MATRIX_MAX_POINTS_TRAFFIC,
  MAPBOX_TIMEOUT_MS,
  MapboxDirectionsApiError,
  provider,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const TOKEN = 'pk.test-mapbox-token'

const SF = { lat: 37.7749, lng: -122.4194 }
const SFO = { lat: 37.6213, lng: -122.379 }
const OAKLAND = { lat: 37.8044, lng: -122.2712 }

/** A Mapbox Directions answer with one route, one leg and two steps. */
const ROUTE_BODY = {
  code: 'Ok',
  uuid: 'abc',
  waypoints: [],
  routes: [
    {
      distance: 21503.2,
      duration: 1288.4,
      weight: 1400,
      weight_name: 'auto',
      geometry: '_p~iF~ps|U_ulLnnqC',
      legs: [
        {
          distance: 21503.2,
          duration: 1288.4,
          summary: 'US 101',
          steps: [
            {
              distance: 120.5,
              duration: 21.2,
              name: 'Market Street',
              maneuver: { type: 'depart', instruction: 'Drive south on Market Street.' },
            },
            {
              distance: 21382.7,
              duration: 1267.2,
              name: '',
              ref: 'US 101',
              maneuver: { type: 'turn', modifier: 'left', instruction: 'Turn left onto US 101.' },
            },
            {
              distance: 0,
              duration: 0,
              name: '',
              maneuver: { type: 'arrive', instruction: 'You have arrived at your destination.' },
            },
          ],
        },
      ],
    },
  ],
}

/** A Mapbox Matrix answer for 2 origins × 2 destinations, one pair unreachable. */
const MATRIX_BODY = {
  code: 'Ok',
  durations: [
    [600.5, 900],
    [null, 300],
  ],
  distances: [
    [5000, 8000.25],
    [null, 2500],
  ],
  sources: [],
  destinations: [],
}

/**
 * Builds a JSON `Response` the way Mapbox answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Returns the URL and init of one recorded fetch call.
 * @param index - Which call (default the first).
 * @returns The URL (parsed and raw) and the init.
 */
const fetchCall = (index = 0): { url: URL; raw: string; init: RequestInit } => {
  const call = mockFetch.mock.calls[index]
  expect(call).toBeDefined()
  const [input, init = {}] = call
  return { url: new URL(String(input)), raw: String(input), init }
}

/**
 * Captures what a promise rejects with.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('MAPBOX_ACCESS_TOKEN', TOKEN)
  vi.stubEnv('MAPBOX_BASE_URL', '')
  unbond(BOND_TYPE)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

describe('getRoute()', () => {
  it('bonds through the core and requests the Directions API with the documented URL', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))
    setProvider(provider)

    const routes = await getRoute(SF, SFO)

    expect(provider.name).toBe('mapbox')
    const { raw, url, init } = fetchCall()
    expect(raw).toBe(
      `${MAPBOX_DEFAULT_BASE_URL}/directions/v5/mapbox/driving/-122.4194,37.7749;-122.379,37.6213` +
        `?alternatives=false&geometries=polyline&overview=full&steps=false&access_token=${TOKEN}`,
    )
    expect(url.searchParams.get('access_token')).toBe(TOKEN)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(routes).toEqual([
      {
        distanceMeters: 21503.2,
        durationSeconds: 1288.4,
        geometry: '_p~iF~ps|U_ulLnnqC',
        legs: [{ distanceMeters: 21503.2, durationSeconds: 1288.4 }],
      },
    ])
    expect(decodePolyline(routes[0]?.geometry ?? '')).toEqual([
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
    ])
  })

  it('maps steps with instruction, measures and road name (or ref) when requested', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    const [route] = await provider.getRoute(SF, SFO, { steps: true })

    expect(fetchCall().url.searchParams.get('steps')).toBe('true')
    expect(route?.legs[0]?.steps).toEqual([
      {
        instruction: 'Drive south on Market Street.',
        distanceMeters: 120.5,
        durationSeconds: 21.2,
        name: 'Market Street',
      },
      {
        instruction: 'Turn left onto US 101.',
        distanceMeters: 21382.7,
        durationSeconds: 1267.2,
        name: 'US 101',
      },
      {
        instruction: 'You have arrived at your destination.',
        distanceMeters: 0,
        durationSeconds: 0,
      },
    ])
  })

  it('routes through waypoints in order and maps the profile and flags', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))

    await provider.getRoute(SF, SFO, {
      mode: 'cycling',
      alternatives: true,
      waypoints: [OAKLAND, { lat: 37.7, lng: -122.45 }],
    })
    await provider.getRoute(SF, SFO, { mode: 'walking' })

    const first = fetchCall(0)
    expect(first.url.pathname).toBe(
      '/directions/v5/mapbox/cycling/-122.4194,37.7749;-122.2712,37.8044;-122.45,37.7;-122.379,37.6213',
    )
    expect(first.url.searchParams.get('alternatives')).toBe('true')
    expect(fetchCall(1).url.pathname).toContain('/directions/v5/mapbox/walking/')
  })

  it('uses driving-traffic for driving only when traffic is on', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))
    const traffic = createProvider({ traffic: true })

    await traffic.getRoute(SF, SFO)
    await traffic.getRoute(SF, SFO, { mode: 'walking' })

    expect(fetchCall(0).url.pathname).toContain('/mapbox/driving-traffic/')
    expect(fetchCall(1).url.pathname).toContain('/mapbox/walking/')
  })

  it('writes coordinates as plain decimals, never exponent notation', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    await provider.getRoute({ lat: 1e-7, lng: -0 }, { lat: 12.3456789, lng: -179.99999949 })

    expect(fetchCall().url.pathname).toBe('/directions/v5/mapbox/driving/0,0;-179.999999,12.345679')
  })

  it('honours the overview setting', async () => {
    const withoutGeometry = {
      ...ROUTE_BODY,
      routes: [{ ...ROUTE_BODY.routes[0], geometry: undefined }],
    }
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, withoutGeometry))
      .mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    const [bare] = await createProvider({ overview: 'none' }).getRoute(SF, SFO)
    await createProvider({ overview: 'simplified' }).getRoute(SF, SFO)

    expect(fetchCall(0).url.searchParams.get('overview')).toBe('false')
    expect(bare).not.toHaveProperty('geometry')
    expect(fetchCall(1).url.searchParams.get('overview')).toBe('simplified')
  })

  it.each([
    ['NoRoute', 200],
    ['NoSegment', 422],
  ])('resolves [] for %s (HTTP %i) without reporting a failure', async (code, status) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(status, { code, message: 'No route found' }))

    await expect(provider.getRoute(SF, SFO)).resolves.toEqual([])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('refuses invalid input with the core 400 error before any request', async () => {
    const bad = rejectionOf(provider.getRoute({ lat: 37.7, lng: 'x' as unknown as number }, SFO))
    await expect(bad).resolves.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.invalidPoint',
    })
    await expect(
      provider.getRoute(SF, SFO, { waypoints: [{ lat: Number.NaN, lng: 0 }] }),
    ).rejects.toThrow('waypoints[0].lat must be a finite number.')
    await expect(
      provider.getRoute(SF, SFO, { mode: 'transit' as 'driving' }),
    ).rejects.toMatchObject({ errorKey: 'directions.error.invalidOptions' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it(`refuses more than ${MAPBOX_DIRECTIONS_MAX_POINTS} points with a 400`, async () => {
    const waypoints = Array.from({ length: MAPBOX_DIRECTIONS_MAX_POINTS - 1 }, () => OAKLAND)

    await expect(provider.getRoute(SF, SFO, { waypoints })).rejects.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.tooManyPoints',
      message: expect.stringContaining('this request has 26'),
    })
    expect(mockFetch).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))
    await expect(
      provider.getRoute(SF, SFO, { waypoints: waypoints.slice(1) }),
    ).resolves.toHaveLength(1)
  })
})

describe('Mapbox failures', () => {
  it('throws MapboxDirectionsApiError for a bad token, reporting only the class', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, { message: 'Not Authorized - Invalid Token' }),
    )

    const error = await rejectionOf(provider.getRoute(SF, SFO))

    expect(error).toBeInstanceOf(MapboxDirectionsApiError)
    expect(error).toMatchObject({
      status: 401,
      message: 'Mapbox API error 401 (Not Authorized - Invalid Token)',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(String((error as Error).message)).not.toContain(TOKEN)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'directions-mapbox',
      operation: 'getRoute',
      error: { name: 'MapboxHttp401' },
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(TOKEN)
  })

  it('carries Mapbox code for a rejected request', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(422, { code: 'InvalidInput', message: 'Too many coordinates' }),
    )

    await expect(provider.getRoute(SF, SFO)).rejects.toMatchObject({
      status: 422,
      code: 'InvalidInput',
      message: 'Mapbox API error 422 InvalidInput (Too many coordinates)',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'directions-mapbox',
      operation: 'getRoute',
      error: { name: 'MapboxHttp422' },
      detail: 'InvalidInput',
    })
  })

  it('reports a network failure and a timeout as their own classes', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(provider.getRoute(SF, SFO)).rejects.toThrow(
      'Mapbox request failed before a response arrived',
    )

    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    await expect(provider.getRoute(SF, SFO)).rejects.toThrow(
      `Mapbox request timed out after ${MAPBOX_TIMEOUT_MS} ms`,
    )

    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'MapboxNetworkError' },
      { name: 'MapboxTimeout' },
    ])
  })

  it('rejects a body that is not JSON, or that has no Ok code', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>gateway</html>', { status: 200 }))
    await expect(provider.getRoute(SF, SFO)).rejects.toMatchObject({
      message: 'Mapbox returned a body that is not a JSON object',
      body: '<html>gateway</html>',
    })

    mockFetch.mockResolvedValueOnce(jsonResponse(200, { code: 'ProfileNotFound' }))
    await expect(provider.getRoute(SF, SFO)).rejects.toThrow('Mapbox answered ProfileNotFound')

    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'MapboxInvalidResponse' },
      { name: 'MapboxUnexpectedCode' },
    ])
  })

  it.each([
    ['routes is not an array', { code: 'Ok', routes: null }],
    [
      'routes[0].distance is not a non-negative number',
      { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], distance: -1 }] },
    ],
    [
      'routes[0].geometry is not an encoded polyline',
      { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], geometry: undefined }] },
    ],
    [
      'routes[0].legs is not an array',
      { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], legs: {} }] },
    ],
    [
      'routes[0].legs[0].steps[0].maneuver.instruction is not a string',
      {
        code: 'Ok',
        routes: [
          {
            ...ROUTE_BODY.routes[0],
            legs: [
              { distance: 1, duration: 1, steps: [{ distance: 1, duration: 1, maneuver: {} }] },
            ],
          },
        ],
      },
    ],
  ])('rejects a route body where %s', async (what, body) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

    await expect(provider.getRoute(SF, SFO, { steps: true })).rejects.toThrow(
      `Mapbox returned an unexpected response: ${what}`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'MapboxInvalidResponse' } }),
    )
  })
})

describe('configuration', () => {
  it('throws a tagged config-missing error naming MAPBOX_ACCESS_TOKEN when unset', async () => {
    vi.stubEnv('MAPBOX_ACCESS_TOKEN', '   ')

    await expect(provider.getRoute(SF, SFO)).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('MAPBOX_ACCESS_TOKEN is not set'),
    })
    await expect(provider.getDistanceMatrix?.([], [SF])).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('trims the token and encodes it into the query string', async () => {
    vi.stubEnv('MAPBOX_ACCESS_TOKEN', ' pk.a+b/c= \n')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    await provider.getRoute(SF, SFO)

    expect(fetchCall().raw).toMatch(/&access_token=pk\.a%2Bb%2Fc%3D$/)
    expect(fetchCall().url.searchParams.get('access_token')).toBe('pk.a+b/c=')
  })

  it('uses MAPBOX_BASE_URL, keeping its path and dropping a trailing slash', async () => {
    vi.stubEnv('MAPBOX_BASE_URL', 'https://proxy.example.com/mapbox/')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    await provider.getRoute(SF, SFO)

    expect(fetchCall().raw).toMatch(
      /^https:\/\/proxy\.example\.com\/mapbox\/directions\/v5\/mapbox\/driving\//,
    )
  })

  it('allows plain http only for this machine', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))
    for (const base of ['http://localhost:4010', 'http://127.0.0.1:4010', 'http://[::1]:4010']) {
      vi.stubEnv('MAPBOX_BASE_URL', base)
      await expect(provider.getRoute(SF, SFO)).resolves.toHaveLength(1)
    }

    for (const base of [
      'http://mapbox-proxy.internal',
      'ftp://api.mapbox.com',
      'https://api.mapbox.com?x=1',
      'https://' + 'user:pass' + '@api.mapbox.com',
      'not a url',
    ]) {
      vi.stubEnv('MAPBOX_BASE_URL', base)
      await expect(provider.getRoute(SF, SFO)).rejects.toThrow(
        /^MAPBOX_BASE_URL must be an https URL/,
      )
    }
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('applies the configured timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))

    await provider.getRoute(SF, SFO)
    await createProvider({ timeoutMs: 2_500 }).getRoute(SF, SFO)

    expect(timeout.mock.calls).toEqual([[MAPBOX_TIMEOUT_MS], [2_500]])
  })

  it('refuses invalid provider settings', () => {
    expect(() => createProvider({ timeoutMs: 0 })).toThrow(RangeError)
    expect(() => createProvider({ timeoutMs: Number.NaN })).toThrow(RangeError)
    expect(() => createProvider({ overview: 'detailed' as 'full' })).toThrow(
      "overview must be one of 'full', 'simplified', 'none'",
    )
  })

  it('registers its secrets, sharing the geolocation bond’s MAPBOX_ACCESS_TOKEN definition', () => {
    expect(getSecretDefinition('MAPBOX_ACCESS_TOKEN')).toEqual({
      key: 'MAPBOX_ACCESS_TOKEN',
      description:
        'Mapbox access token — Copy the default public token (or create a scoped one) from your Mapbox account.',
      helpUrl: 'https://account.mapbox.com/access-tokens/',
      required: true,
      example: 'pk.ey...',
    })
    expect(getSecretDefinition('MAPBOX_BASE_URL')?.required).toBe(false)
    expect(directionsMapboxSecretDefinitions.map((definition) => definition.key)).toEqual([
      'MAPBOX_ACCESS_TOKEN',
      'MAPBOX_BASE_URL',
    ])
  })
})

describe('getDistanceMatrix()', () => {
  it('requests the Matrix API with sources, destinations and both annotations', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, MATRIX_BODY))
    setProvider(provider)

    const result = await getDistanceMatrix([SF, OAKLAND], [SFO, SF], { mode: 'walking' })

    const { raw } = fetchCall()
    expect(raw).toBe(
      `${MAPBOX_DEFAULT_BASE_URL}/directions-matrix/v1/mapbox/walking/` +
        '-122.4194,37.7749;-122.2712,37.8044;-122.379,37.6213;-122.4194,37.7749' +
        `?sources=0;1&destinations=2;3&annotations=duration,distance&access_token=${TOKEN}`,
    )
    expect(result).toEqual({
      durationsSeconds: [
        [600.5, 900],
        [null, 300],
      ],
      distancesMeters: [
        [5000, 8000.25],
        [null, 2500],
      ],
    })
  })

  it('returns an empty matrix without a request when a side is empty', async () => {
    await expect(provider.getDistanceMatrix?.([SF, SFO], [])).resolves.toEqual({
      durationsSeconds: [[], []],
      distancesMeters: [[], []],
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it(`refuses more than ${MAPBOX_MATRIX_MAX_POINTS} points, or ${MAPBOX_MATRIX_MAX_POINTS_TRAFFIC} with traffic`, async () => {
    const twelve = Array.from({ length: 12 }, () => SF)
    const thirteen = Array.from({ length: 13 }, () => SFO)
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        code: 'Ok',
        durations: twelve.map(() => thirteen.map(() => 1)),
        distances: twelve.map(() => thirteen.map(() => 1)),
      }),
    )
    await expect(provider.getDistanceMatrix?.(twelve, thirteen)).resolves.toBeDefined()

    await expect(provider.getDistanceMatrix?.(twelve, [...thirteen, SF])).rejects.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.tooManyPoints',
      message: expect.stringContaining('at most 25 points'),
    })
    await expect(
      createProvider({ traffic: true }).getDistanceMatrix?.(
        twelve.slice(0, 5),
        thirteen.slice(0, 6),
      ),
    ).rejects.toThrow('A Mapbox driving-traffic distance matrix takes at most 10 points')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('resolves an all-null matrix for a no-route answer', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { code: 'NoRoute' }))

    await expect(provider.getDistanceMatrix?.([SF], [SFO, OAKLAND])).resolves.toEqual({
      durationsSeconds: [[null, null]],
      distancesMeters: [[null, null]],
    })
  })

  it.each([
    ['durations is not 2 rows', { ...MATRIX_BODY, durations: [[1, 2]] }],
    ['distances[1] is not 2 cells', { ...MATRIX_BODY, distances: [[1, 2], [3]] }],
    [
      'durations[0][1] is not a non-negative number or null',
      {
        ...MATRIX_BODY,
        durations: [
          [1, 'x'],
          [1, 2],
        ],
      },
    ],
    ['distances is not 2 rows', { ...MATRIX_BODY, distances: undefined }],
  ])('rejects a matrix body where %s', async (what, body) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

    await expect(provider.getDistanceMatrix?.([SF, OAKLAND], [SFO, SF])).rejects.toThrow(
      `Mapbox returned an unexpected response: ${what}`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'getDistanceMatrix' }),
    )
  })

  it('refuses invalid points before any request', async () => {
    await expect(
      provider.getDistanceMatrix?.([SF], [{ latitude: 1, longitude: 2 } as unknown as typeof SF]),
    ).rejects.toThrow('destinations[0].lat is missing — rename latitude/longitude to lat/lng.')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
