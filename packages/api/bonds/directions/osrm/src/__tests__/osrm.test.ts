/**
 * Tests for the OSRM directions provider and its HTTP client.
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
import { BOND_TYPE, getDistanceMatrix, getRoute, setProvider } from '@molecule/api-directions'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  createProvider,
  directionsOsrmSecretDefinitions,
  OSRM_DEFAULT_BASE_URL,
  OSRM_DEFAULT_USER_AGENT,
  OSRM_TIMEOUT_MS,
  OsrmApiError,
  provider,
  resolveOsrmBaseUrl,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const MITTE = { lat: 52.517037, lng: 13.38886 }
const KREUZBERG = { lat: 52.496891, lng: 13.385983 }
const ALEX = { lat: 52.5206, lng: 13.4094 }

/** An OSRM route answer with one route, one leg and three steps. */
const ROUTE_BODY = {
  code: 'Ok',
  waypoints: [],
  routes: [
    {
      distance: 2833.4,
      duration: 402.7,
      weight: 402.7,
      weight_name: 'routability',
      geometry: 'mfp_I__vpA',
      legs: [
        {
          distance: 2833.4,
          duration: 402.7,
          summary: 'Friedrichstraße',
          steps: [
            {
              distance: 520.1,
              duration: 80.2,
              name: 'Friedrichstraße',
              mode: 'driving',
              maneuver: { type: 'depart', bearing_after: 178, location: [13.38886, 52.517037] },
            },
            {
              distance: 2313.3,
              duration: 322.5,
              name: '',
              ref: 'B 96',
              mode: 'driving',
              maneuver: { type: 'turn', modifier: 'left', location: [13.388, 52.512] },
            },
            {
              distance: 0,
              duration: 0,
              name: '',
              mode: 'driving',
              maneuver: { type: 'arrive', modifier: 'right', location: [13.385983, 52.496891] },
            },
          ],
        },
      ],
    },
  ],
}

/** An OSRM table answer for 1 origin × 2 destinations, one unreachable. */
const TABLE_BODY = {
  code: 'Ok',
  durations: [[402.7, null]],
  distances: [[2833.4, null]],
  sources: [],
  destinations: [],
}

/**
 * Builds a JSON `Response` the way OSRM answers.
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
 * @returns The URL (parsed and raw), the init, and its headers.
 */
const fetchCall = (index = 0): { url: URL; raw: string; init: RequestInit; headers: Headers } => {
  const call = mockFetch.mock.calls[index]
  expect(call).toBeDefined()
  const [input, init = {}] = call
  return {
    url: new URL(String(input)),
    raw: String(input),
    init,
    headers: new Headers(init.headers),
  }
}

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch)
  for (const key of [
    'OSRM_BASE_URL',
    'OSRM_DRIVING_BASE_URL',
    'OSRM_WALKING_BASE_URL',
    'OSRM_CYCLING_BASE_URL',
  ]) {
    vi.stubEnv(key, '')
  }
  unbond(BOND_TYPE)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

describe('getRoute()', () => {
  it('bonds through the core and requests the route service with the documented URL', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))
    setProvider(provider)

    const routes = await getRoute(MITTE, KREUZBERG)

    expect(provider.name).toBe('osrm')
    const { raw, init, headers } = fetchCall()
    expect(raw).toBe(
      `${OSRM_DEFAULT_BASE_URL}/route/v1/driving/13.38886,52.517037;13.385983,52.496891` +
        '?alternatives=false&steps=false&geometries=polyline&overview=full',
    )
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('User-Agent')).toBe(OSRM_DEFAULT_USER_AGENT)
    expect(routes).toEqual([
      {
        distanceMeters: 2833.4,
        durationSeconds: 402.7,
        geometry: 'mfp_I__vpA',
        legs: [{ distanceMeters: 2833.4, durationSeconds: 402.7 }],
      },
    ])
  })

  it('maps steps with written instructions and road names when requested', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, ROUTE_BODY))

    const [route] = await provider.getRoute(MITTE, KREUZBERG, { steps: true })

    expect(fetchCall().url.searchParams.get('steps')).toBe('true')
    expect(route?.legs[0]?.steps).toEqual([
      {
        instruction: 'Head south on Friedrichstraße',
        distanceMeters: 520.1,
        durationSeconds: 80.2,
        name: 'Friedrichstraße',
      },
      {
        instruction: 'Turn left onto B 96',
        distanceMeters: 2313.3,
        durationSeconds: 322.5,
        name: 'B 96',
      },
      {
        instruction: 'Arrive at your destination, on the right',
        distanceMeters: 0,
        durationSeconds: 0,
      },
    ])
  })

  it('words arrivals at intermediate waypoints by leg', async () => {
    const leg = ROUTE_BODY.routes[0].legs[0]
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], legs: [leg, leg] }] }),
    )

    const [route] = await provider.getRoute(MITTE, KREUZBERG, { steps: true, waypoints: [ALEX] })

    expect(route?.legs.map((l) => l.steps?.at(-1)?.instruction)).toEqual([
      'Arrive at waypoint 1, on the right',
      'Arrive at your destination, on the right',
    ])
    expect(fetchCall().url.pathname).toBe(
      '/route/v1/driving/13.38886,52.517037;13.4094,52.5206;13.385983,52.496891',
    )
  })

  it('maps alternatives and overview, and writes plain-decimal coordinates', async () => {
    const bare = { ...ROUTE_BODY, routes: [{ ...ROUTE_BODY.routes[0], geometry: undefined }] }
    mockFetch.mockResolvedValueOnce(jsonResponse(200, bare))

    const [route] = await createProvider({ overview: 'none' }).getRoute(
      { lat: 1e-7, lng: -0 },
      { lat: -33.8688197, lng: 151.2092956 },
      { alternatives: true },
    )

    const { url } = fetchCall()
    expect(url.pathname).toBe('/route/v1/driving/0,0;151.209296,-33.86882')
    expect(url.searchParams.get('alternatives')).toBe('true')
    expect(url.searchParams.get('overview')).toBe('false')
    expect(route).not.toHaveProperty('geometry')
  })

  it.each([
    ['NoRoute', 400],
    ['NoSegment', 400],
  ])('resolves [] for %s (HTTP %i) without reporting a failure', async (code, status) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(status, { code, message: 'Impossible route' }))

    await expect(provider.getRoute(MITTE, KREUZBERG)).resolves.toEqual([])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('refuses invalid input with the core 400 error before any request', async () => {
    await expect(provider.getRoute({ lat: 200, lng: 0 }, KREUZBERG)).rejects.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.invalidPoint',
    })
    await expect(
      provider.getRoute(MITTE, KREUZBERG, {
        waypoints: [[13.4, 52.5] as unknown as typeof MITTE],
      }),
    ).rejects.toThrow(/waypoints\[0\] must be a \{ lat, lng \} object — it is an array/)
    await expect(
      provider.getRoute(MITTE, KREUZBERG, { steps: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({ errorKey: 'directions.error.invalidOptions' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws the core 400 for a TooBig answer', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(400, { code: 'TooBig', message: 'Too many' }))

    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toMatchObject({
      statusCode: 400,
      errorKey: 'directions.error.tooManyPoints',
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})

describe('servers per mode', () => {
  it('refuses walking and cycling on the car-only demo server', async () => {
    await expect(provider.getRoute(MITTE, KREUZBERG, { mode: 'walking' })).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringMatching(
        /^OSRM_WALKING_BASE_URL is not set — walking routing is disabled\./,
      ),
    })
    await expect(
      provider.getDistanceMatrix?.([MITTE], [KREUZBERG], { mode: 'cycling' }),
    ).rejects.toThrow(/^OSRM_CYCLING_BASE_URL is not set/)

    vi.stubEnv('OSRM_BASE_URL', 'https://router.project-osrm.org/')
    expect(() => resolveOsrmBaseUrl('walking')).toThrow(/OSRM_WALKING_BASE_URL/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('prefers OSRM_<MODE>_BASE_URL, then OSRM_BASE_URL, then the demo server for driving', () => {
    expect(resolveOsrmBaseUrl('driving')).toBe(OSRM_DEFAULT_BASE_URL)

    vi.stubEnv('OSRM_BASE_URL', ' http://osrm:5000/ ')
    expect(resolveOsrmBaseUrl('driving')).toBe('http://osrm:5000')
    expect(resolveOsrmBaseUrl('walking')).toBe('http://osrm:5000')

    vi.stubEnv('OSRM_CYCLING_BASE_URL', 'https://bike.example.com/osrm')
    expect(resolveOsrmBaseUrl('cycling')).toBe('https://bike.example.com/osrm')
    expect(resolveOsrmBaseUrl('driving')).toBe('http://osrm:5000')
  })

  it('refuses a malformed server URL, naming the variable', () => {
    vi.stubEnv('OSRM_BASE_URL', 'ftp://osrm')
    expect(() => resolveOsrmBaseUrl('driving')).toThrow(/^OSRM_BASE_URL must be an http\(s\) URL/)
    vi.stubEnv('OSRM_WALKING_BASE_URL', 'http://osrm:5000?key=1')
    expect(() => resolveOsrmBaseUrl('walking')).toThrow(/^OSRM_WALKING_BASE_URL must be/)
    vi.stubEnv('OSRM_DRIVING_BASE_URL', 'http://' + 'user:pw' + '@osrm')
    expect(() => resolveOsrmBaseUrl('driving')).toThrow(/^OSRM_DRIVING_BASE_URL must be/)
  })

  it('sends each mode to its server with its profile segment', async () => {
    vi.stubEnv('OSRM_WALKING_BASE_URL', 'http://osrm-foot:5000')
    vi.stubEnv('OSRM_BASE_URL', 'https://osrm.example.com/api/')
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))
    const custom = createProvider({ profiles: { walking: 'foot', cycling: 'bike' } })

    await custom.getRoute(MITTE, KREUZBERG, { mode: 'walking' })
    await custom.getRoute(MITTE, KREUZBERG, { mode: 'cycling' })
    await custom.getRoute(MITTE, KREUZBERG)

    expect(fetchCall(0).raw).toMatch(/^http:\/\/osrm-foot:5000\/route\/v1\/foot\//)
    expect(fetchCall(1).raw).toMatch(/^https:\/\/osrm\.example\.com\/api\/route\/v1\/bike\//)
    expect(fetchCall(2).raw).toMatch(/^https:\/\/osrm\.example\.com\/api\/route\/v1\/driving\//)
  })
})

describe('OSRM failures', () => {
  it('throws OsrmApiError for a refused query, reporting only the class and code', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        code: 'InvalidQuery',
        message: 'Query string malformed close to position 28',
      }),
    )

    const error = await provider.getRoute(MITTE, KREUZBERG).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(OsrmApiError)
    expect(error).toMatchObject({
      status: 400,
      code: 'InvalidQuery',
      message: 'OSRM error 400 InvalidQuery (Query string malformed close to position 28)',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'directions-osrm',
      operation: 'getRoute',
      error: { name: 'OsrmHttp400' },
      detail: 'InvalidQuery',
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain('52.5')
  })

  it('reports a rate limit, a network failure and a timeout as their own classes', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Too Many Requests', { status: 429 }))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toMatchObject({
      status: 429,
      body: 'Too Many Requests',
      message: 'OSRM error 429',
    })

    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toThrow(
      'OSRM request failed before a response arrived',
    )

    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toThrow(
      `OSRM request timed out after ${OSRM_TIMEOUT_MS} ms`,
    )

    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'OsrmHttp429' },
      { name: 'OsrmNetworkError' },
      { name: 'OsrmTimeout' },
    ])
  })

  it('rejects a body that is not JSON, or that has no Ok code', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>proxy</html>', { status: 200 }))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toThrow(
      'OSRM returned a body that is not a JSON object',
    )
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { code: 'NotImplemented' }))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toThrow(
      'OSRM answered NotImplemented',
    )
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { routes: [] }))
    await expect(provider.getRoute(MITTE, KREUZBERG)).rejects.toThrow(
      'OSRM answered without a code',
    )
  })

  it.each([
    ['routes is not an array', { code: 'Ok' }],
    [
      'routes[0].duration is not a non-negative number',
      { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], duration: 'slow' }] },
    ],
    [
      'routes[0].legs[0].steps is not an array',
      { code: 'Ok', routes: [{ ...ROUTE_BODY.routes[0], legs: [{ distance: 1, duration: 1 }] }] },
    ],
    [
      'routes[0].legs[0].steps[0].maneuver is not an object',
      {
        code: 'Ok',
        routes: [
          {
            ...ROUTE_BODY.routes[0],
            legs: [{ distance: 1, duration: 1, steps: [{ distance: 1, duration: 1 }] }],
          },
        ],
      },
    ],
  ])('rejects a route body where %s', async (what, body) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

    await expect(provider.getRoute(MITTE, KREUZBERG, { steps: true })).rejects.toThrow(
      `OSRM returned an unexpected response: ${what}`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'OsrmInvalidResponse' } }),
    )
  })
})

describe('configuration', () => {
  it('applies the configured timeout and User-Agent', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockImplementation(async () => jsonResponse(200, ROUTE_BODY))

    await provider.getRoute(MITTE, KREUZBERG)
    await createProvider({ timeoutMs: 3_000, userAgent: 'my-app/1.0' }).getRoute(MITTE, KREUZBERG)

    expect(timeout.mock.calls).toEqual([[OSRM_TIMEOUT_MS], [3_000]])
    expect(fetchCall(1).headers.get('User-Agent')).toBe('my-app/1.0')
  })

  it('refuses invalid provider settings', () => {
    expect(() => createProvider({ timeoutMs: -1 })).toThrow(RangeError)
    expect(() => createProvider({ overview: 'all' as 'full' })).toThrow(/overview must be one of/)
    expect(() => createProvider({ profiles: { walking: '../foot' } })).toThrow(
      "profiles.walking must be letters, digits, '-' and '_' only",
    )
    expect(() => createProvider({ userAgent: 'a\r\nX-Injected: 1' })).toThrow(
      'userAgent must be a single line.',
    )
  })

  it('registers its server settings as optional secrets', () => {
    expect(directionsOsrmSecretDefinitions.map((definition) => definition.key)).toEqual([
      'OSRM_BASE_URL',
      'OSRM_DRIVING_BASE_URL',
      'OSRM_WALKING_BASE_URL',
      'OSRM_CYCLING_BASE_URL',
    ])
    for (const definition of directionsOsrmSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
      expect(definition.required).toBe(false)
    }
  })
})

describe('getDistanceMatrix()', () => {
  it('requests the table service with sources, destinations and both annotations', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, TABLE_BODY))
    setProvider(provider)

    const result = await getDistanceMatrix([MITTE], [KREUZBERG, ALEX])

    expect(fetchCall().raw).toBe(
      `${OSRM_DEFAULT_BASE_URL}/table/v1/driving/13.38886,52.517037;13.385983,52.496891;13.4094,52.5206` +
        '?sources=0&destinations=1;2&annotations=duration,distance',
    )
    expect(result).toEqual({
      durationsSeconds: [[402.7, null]],
      distancesMeters: [[2833.4, null]],
    })
  })

  it('returns an empty matrix without a request when a side is empty', async () => {
    await expect(provider.getDistanceMatrix?.([], [MITTE])).resolves.toEqual({
      durationsSeconds: [],
      distancesMeters: [],
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['NoTable', 'NoRoute', 'NoSegment'])(
    'resolves an all-null matrix for %s',
    async (code) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { code }))

      await expect(provider.getDistanceMatrix?.([MITTE, ALEX], [KREUZBERG])).resolves.toEqual({
        durationsSeconds: [[null], [null]],
        distancesMeters: [[null], [null]],
      })
    },
  )

  it.each([
    ['distances is not 1 rows', { ...TABLE_BODY, distances: undefined }],
    ['durations[0] is not 2 cells', { ...TABLE_BODY, durations: [[1]] }],
    [
      'distances[0][0] is not a non-negative number or null',
      { ...TABLE_BODY, distances: [[-5, null]] },
    ],
  ])('rejects a table body where %s', async (what, body) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

    await expect(provider.getDistanceMatrix?.([MITTE], [KREUZBERG, ALEX])).rejects.toThrow(
      `OSRM returned an unexpected response: ${what}`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'getDistanceMatrix' }),
    )
  })

  it('refuses invalid points before any request', async () => {
    await expect(
      provider.getDistanceMatrix?.(
        [{ lat: 52.5, lon: 13.4 } as unknown as typeof MITTE],
        [KREUZBERG],
      ),
    ).rejects.toThrow('origins[0].lng is missing — rename lon to lng.')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
