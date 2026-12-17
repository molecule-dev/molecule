/**
 * Tests for the MaxMind IP geolocation provider and its HTTP client.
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
import { BOND_TYPE, lookupIp, lookupIpBatch, setProvider } from '@molecule/api-ip-geolocation'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  createProvider,
  fetchMaxMind,
  ipGeolocationMaxMindSecretDefinitions,
  MAXMIND_DEFAULT_BASE_URL,
  MAXMIND_GEOLITE_BASE_URL,
  MAXMIND_TIMEOUT_MS,
  MaxMindApiError,
  type MaxMindProviderOptions,
  type MaxMindRequestOptions,
  provider,
  resolveMaxMindService,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ACCOUNT_ID = '123456'
const LICENSE_KEY = 'test-maxmind-license-key'
const BASIC = `Basic ${Buffer.from(`${ACCOUNT_ID}:${LICENSE_KEY}`).toString('base64')}`

/** MaxMind's GeoIP2 City record for 8.8.8.8 (trimmed). */
const GOOGLE_RECORD = {
  continent: { code: 'NA', geoname_id: 6255149, names: { en: 'North America' } },
  country: { geoname_id: 6252001, iso_code: 'US', names: { en: 'United States' } },
  location: {
    accuracy_radius: 1000,
    latitude: 37.751,
    longitude: -97.822,
    time_zone: 'America/Chicago',
  },
  registered_country: { geoname_id: 6252001, iso_code: 'US', names: { en: 'United States' } },
  traits: {
    autonomous_system_number: 15169,
    autonomous_system_organization: 'GOOGLE',
    ip_address: '8.8.8.8',
    network: '8.8.8.0/23',
  },
  maxmind: { queries_remaining: 9999 },
}

/** What the provider resolves for `GOOGLE_RECORD`. */
const GOOGLE_LOCATION = {
  ip: '8.8.8.8',
  country: 'United States',
  countryCode: 'US',
  latitude: 37.751,
  longitude: -97.822,
  timezone: 'America/Chicago',
  asn: 'AS15169',
  org: 'GOOGLE',
  isBogon: false,
}

/**
 * Builds a JSON `Response` the way MaxMind answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/vnd.maxmind.com-city+json; charset=UTF-8; version=2.1',
    },
  })

/**
 * Returns the URL and init of one recorded fetch call.
 * @param index - Which call (default the first).
 * @returns The URL as a string, the init, and its headers.
 */
const fetchCall = (index = 0): { url: string; init: RequestInit; headers: Headers } => {
  const call = mockFetch.mock.calls[index]
  expect(call).toBeDefined()
  const [input, init = {}] = call
  return { url: String(input), init, headers: new Headers(init.headers) }
}

/**
 * Builds the URL a lookup requests.
 * @param endpoint - The web service.
 * @param ip - The canonical address.
 * @param base - The base URL.
 * @returns The request URL.
 */
const serviceUrl = (endpoint: string, ip: string, base = MAXMIND_DEFAULT_BASE_URL): string =>
  `${base}/geoip/v2.1/${endpoint}/${ip}`

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('MAXMIND_ACCOUNT_ID', ACCOUNT_ID)
  vi.stubEnv('MAXMIND_LICENSE_KEY', LICENSE_KEY)
  vi.stubEnv('MAXMIND_ENDPOINT', '')
  vi.stubEnv('MAXMIND_BASE_URL', '')
  provider.clearCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('secrets', () => {
  it('registers the two credentials as required and the two service settings as optional', () => {
    expect(getSecretDefinition('MAXMIND_ACCOUNT_ID')).toMatchObject({ required: true })
    expect(getSecretDefinition('MAXMIND_LICENSE_KEY')).toMatchObject({ required: true })
    expect(getSecretDefinition('MAXMIND_ENDPOINT')).toMatchObject({
      required: false,
      default: 'city',
    })
    expect(getSecretDefinition('MAXMIND_BASE_URL')).toMatchObject({
      required: false,
      default: MAXMIND_DEFAULT_BASE_URL,
    })
    expect(ipGeolocationMaxMindSecretDefinitions.map((definition) => definition.key)).toEqual([
      'MAXMIND_ACCOUNT_ID',
      'MAXMIND_LICENSE_KEY',
      'MAXMIND_ENDPOINT',
      'MAXMIND_BASE_URL',
    ])
  })

  it('declares patterns that accept exactly the values the bond accepts', () => {
    const pattern = (key: string): RegExp =>
      new RegExp(String(getSecretDefinition(key)?.pattern ?? '(?!)'))

    expect(pattern('MAXMIND_ACCOUNT_ID').test('123456')).toBe(true)
    expect(pattern('MAXMIND_ACCOUNT_ID').test(' 123456\n')).toBe(true)
    expect(pattern('MAXMIND_ACCOUNT_ID').test('me@example.com')).toBe(false)
    for (const endpoint of ['city', 'country', 'insights', ' city\n']) {
      expect(pattern('MAXMIND_ENDPOINT').test(endpoint)).toBe(true)
    }
    for (const endpoint of ['City', 'precision', 'city/../me']) {
      expect(pattern('MAXMIND_ENDPOINT').test(endpoint)).toBe(false)
    }
  })
})

describe('configuration', () => {
  it.each([
    ['MAXMIND_ACCOUNT_ID', '8.8.8.8'],
    ['MAXMIND_ACCOUNT_ID', '127.0.0.1'],
    ['MAXMIND_LICENSE_KEY', 'not-an-ip'],
    ['MAXMIND_LICENSE_KEY', '8.8.8.8'],
  ])(
    'rejects with a tagged config error naming %s while it is unset (lookup %j)',
    async (key, ip) => {
      vi.stubEnv(key, '  ')

      const error: unknown = await createProvider()
        .lookup(ip)
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain(key)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('rejects lookupIpBatch with the config error too, even when nothing would be sent', async () => {
    unbond(BOND_TYPE)
    setProvider(createProvider())
    vi.stubEnv('MAXMIND_LICENSE_KEY', '')

    await expect(lookupIpBatch(['10.0.0.1'])).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
    unbond(BOND_TYPE)
  })

  it('refuses a non-numeric account ID without echoing it', async () => {
    vi.stubEnv('MAXMIND_ACCOUNT_ID', 'pasted-license-key-here')

    const error: unknown = await createProvider()
      .lookup('127.0.0.1')
      .catch((caught: unknown) => caught)

    expect(String(error)).toMatch(/MAXMIND_ACCOUNT_ID must be your numeric MaxMind account ID/)
    expect(String(error)).not.toContain('pasted-license-key-here')
    expect(error).not.toHaveProperty('statusCode')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the credentials on each lookup and trims the newline a secret file leaves', async () => {
    vi.stubEnv('MAXMIND_ACCOUNT_ID', ` ${ACCOUNT_ID}\n`)
    vi.stubEnv('MAXMIND_LICENSE_KEY', `${LICENSE_KEY}\n`)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider().lookup('8.8.8.8')

    expect(fetchCall().headers.get('authorization')).toBe(BASIC)
  })

  it.each(['city', 'country', 'insights'])('queries MAXMIND_ENDPOINT=%s', async (endpoint) => {
    vi.stubEnv('MAXMIND_ENDPOINT', ` ${endpoint} `)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider().lookup('8.8.8.8')

    expect(fetchCall().url).toBe(serviceUrl(endpoint, '8.8.8.8'))
  })

  it('prefers the endpoint option over MAXMIND_ENDPOINT', async () => {
    vi.stubEnv('MAXMIND_ENDPOINT', 'country')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider({ endpoint: 'insights' }).lookup('8.8.8.8')

    expect(fetchCall().url).toBe(serviceUrl('insights', '8.8.8.8'))
  })

  it.each(['City', 'precision', 'city/../me', 'insights?x=1'])(
    'rejects MAXMIND_ENDPOINT=%j on every lookup without sending anything',
    async (endpoint) => {
      vi.stubEnv('MAXMIND_ENDPOINT', endpoint)

      await expect(createProvider().lookup('127.0.0.1')).rejects.toThrow(/MAXMIND_ENDPOINT/)
      await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(/MAXMIND_ENDPOINT/)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('honors MAXMIND_BASE_URL, trimming a trailing slash', async () => {
    vi.stubEnv('MAXMIND_BASE_URL', 'https://egress.example.com/maxmind/')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider().lookup('8.8.8.8')

    expect(fetchCall().url).toBe(
      serviceUrl('city', '8.8.8.8', 'https://egress.example.com/maxmind'),
    )
  })

  it('queries GeoLite2 when MAXMIND_BASE_URL points at geolite.info', async () => {
    vi.stubEnv('MAXMIND_BASE_URL', MAXMIND_GEOLITE_BASE_URL)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await expect(createProvider().lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(fetchCall().url).toBe('https://geolite.info/geoip/v2.1/city/8.8.8.8')
  })

  it('refuses insights on GeoLite2, which has no Insights service', async () => {
    vi.stubEnv('MAXMIND_BASE_URL', `${MAXMIND_GEOLITE_BASE_URL}/`)
    vi.stubEnv('MAXMIND_ENDPOINT', 'insights')

    await expect(createProvider().lookup('127.0.0.1')).rejects.toThrow(
      /GeoLite2 web services \(geolite\.info\) offer only the country and city endpoints/,
    )
    await expect(createProvider({ endpoint: 'country' }).lookup('127.0.0.1')).resolves.toEqual({
      ip: '127.0.0.1',
      isBogon: true,
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    'geoip.maxmind.com',
    'ftp://geoip.maxmind.com',
    'https://geoip.maxmind.com/?x=1',
    'https://geoip.maxmind.com/#x',
    'https://' + '123456:key' + '@geoip.maxmind.com',
  ])('rejects the MAXMIND_BASE_URL %j without sending anything', async (baseUrl) => {
    vi.stubEnv('MAXMIND_BASE_URL', baseUrl)

    await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(/MAXMIND_BASE_URL/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('resolveMaxMindService reports the service without the credentials', () => {
    vi.stubEnv('MAXMIND_ENDPOINT', 'country')

    expect(resolveMaxMindService()).toEqual({
      baseUrl: MAXMIND_DEFAULT_BASE_URL,
      endpoint: 'country',
    })
    expect(resolveMaxMindService('insights')).toEqual({
      baseUrl: MAXMIND_DEFAULT_BASE_URL,
      endpoint: 'insights',
    })
  })

  it.each<MaxMindProviderOptions>([
    { cache: { maxEntries: 0 } },
    { cache: { ttlMs: -1 } },
    { timeoutMs: 0 },
    { timeoutMs: Number.NaN },
    { locales: [''] },
    { locales: ['en', '  '] },
  ])('createProvider(%j) throws a RangeError', (options) => {
    expect(() => createProvider(options)).toThrow(RangeError)
  })

  it.each([{ endpoint: 'precision' }, { endpoint: 'me' }, { locales: [7] }])(
    'createProvider(%j) from untyped JavaScript throws a RangeError',
    (options) => {
      // A JavaScript caller (or a value read from config) is not held to the
      // option types, so the runtime check is what stands between it and the URL.
      const untyped: unknown = options
      expect(() => createProvider(untyped as MaxMindProviderOptions)).toThrow(RangeError)
    },
  )
})

describe('lookup', () => {
  it("is named 'maxmind'", () => {
    expect(provider.name).toBe('maxmind')
    expect(createProvider().name).toBe('maxmind')
  })

  it('GETs /geoip/v2.1/city/<ip> with Basic auth, JSON accept, refused redirects and a timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await expect(createProvider().lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)

    const { url, init, headers } = fetchCall()
    expect(url).toBe(serviceUrl('city', '8.8.8.8'))
    expect(url).not.toContain(LICENSE_KEY)
    expect(url).not.toContain(ACCOUNT_ID)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.body).toBeUndefined()
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('authorization')).toBe(BASIC)
    expect(headers.get('accept')).toBe('application/json')
    expect(timeout).toHaveBeenCalledWith(MAXMIND_TIMEOUT_MS)
  })

  it('uses the timeoutMs option', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider({ timeoutMs: 2_500 }).lookup('8.8.8.8')

    expect(timeout).toHaveBeenCalledWith(2_500)
  })

  it('names region and city in the preferred locale', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        city: { names: { de: 'München', en: 'Munich' } },
        country: { iso_code: 'DE' },
        subdivisions: [{ iso_code: 'BY', names: { de: 'Bayern', en: 'Bavaria' } }],
      }),
    )

    await expect(createProvider({ locales: ['de'] }).lookup('93.184.216.34')).resolves.toEqual({
      ip: '93.184.216.34',
      country: 'Germany',
      countryCode: 'DE',
      region: 'Bayern',
      city: 'München',
      isBogon: false,
    })
  })

  it.each([
    ['2001:4860:4860:0:0:0:0:8888', '2001:4860:4860::8888'],
    ['::ffff:8.8.8.8', '8.8.8.8'],
    [' 8.8.8.8 ', '8.8.8.8'],
  ])('looks %j up as the canonical %j', async (input, canonical) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { country: { iso_code: 'US' } }))

    const location = await createProvider().lookup(input)

    expect(fetchCall().url).toBe(serviceUrl('city', canonical))
    expect(location).toMatchObject({ ip: canonical, countryCode: 'US', isBogon: false })
  })

  it.each([
    '',
    '  ',
    'unknown',
    'me',
    '../me',
    '..%2Fme',
    '../insights/8.8.8.8',
    '8.8.8.8?x=1',
    '8.8.8.8/../me',
    '8.8.8.8#frag',
    '8.8.8.8:443',
    '[2001:4860:4860::8888]',
    'fe80::1%eth0',
    '8.8.8.8, 10.0.0.1',
    'http://evil.example.com',
  ])('resolves null for %j without a request', async (input) => {
    await expect(createProvider().lookup(input)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['../me', '8.8.8.8/../me', 'me', '::ffff:8.8.8.8 ', '8.8.8.8?x=1'])(
    'fetchMaxMind refuses %j with a TypeError before building a URL',
    async (input) => {
      await expect(fetchMaxMind(input)).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('fetchMaxMind returns the raw record for fields the core shape does not carry', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        ...GOOGLE_RECORD,
        traits: { ...GOOGLE_RECORD.traits, is_anonymous: false },
      }),
    )

    const answer = await fetchMaxMind('8.8.8.8', { endpoint: 'insights' })

    expect(fetchCall().url).toBe(serviceUrl('insights', '8.8.8.8'))
    expect(answer).toMatchObject({ kind: 'record', record: { traits: { is_anonymous: false } } })
  })

  it('fetchMaxMind refuses an endpoint outside the three services', async () => {
    // As an untyped JavaScript caller would pass it.
    const options: unknown = { endpoint: 'me' }

    await expect(fetchMaxMind('8.8.8.8', options as MaxMindRequestOptions)).rejects.toThrow(
      RangeError,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('bogons and MaxMind answers without a location', () => {
  it.each([
    ['10.0.0.1', '10.0.0.1'],
    ['192.168.1.10', '192.168.1.10'],
    ['::1', '::1'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['fd00::1', 'fd00::1'],
  ])('answers %j locally as { ip: %j, isBogon: true }', async (input, ip) => {
    await expect(createProvider().lookup(input)).resolves.toEqual({ ip, isBogon: true })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("resolves null for a bogon with { bogons: 'null' }", async () => {
    await expect(createProvider({ bogons: 'null' }).lookup('10.0.0.1')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('treats an address MaxMind reports as reserved like a local bogon, without telemetry', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(400, {
        code: 'IP_ADDRESS_RESERVED',
        error: 'The value 192.88.99.1 belongs to a reserved or private range.',
      }),
    )

    await expect(createProvider().lookup('192.88.99.1')).resolves.toEqual({
      ip: '192.88.99.1',
      isBogon: true,
    })
    await expect(createProvider({ bogons: 'null' }).lookup('192.88.99.1')).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves a public address MaxMind has no data for as one with no location, and caches it', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(404, {
        code: 'IP_ADDRESS_NOT_FOUND',
        error: 'The address 1.2.3.4 is not in the database.',
      }),
    )
    const maxmind = createProvider()

    await expect(maxmind.lookup('1.2.3.4')).resolves.toEqual({ ip: '1.2.3.4', isBogon: false })
    await expect(maxmind.lookup('1.2.3.4')).resolves.toEqual({ ip: '1.2.3.4', isBogon: false })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('does not mistake a 404 without MaxMind’s code (a wrong base URL) for "not found"', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Not Found</html>', { status: 404 }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({
      name: 'MaxMindApiError',
      status: 404,
      code: undefined,
    })
  })

  it('does not treat a 5xx carrying a not-found code as an answer', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(503, { code: 'IP_ADDRESS_NOT_FOUND' }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toBeInstanceOf(MaxMindApiError)
  })
})

describe('cache', () => {
  it('answers a repeat lookup — in any notation — from the cache', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider()

    await maxmind.lookup('8.8.8.8')
    await expect(maxmind.lookup('::ffff:8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('keys the cache by service, so a country answer is never served for city', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { country: { iso_code: 'US' } }))
      .mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider()

    vi.stubEnv('MAXMIND_ENDPOINT', 'country')
    await maxmind.lookup('8.8.8.8')
    vi.stubEnv('MAXMIND_ENDPOINT', 'city')
    await expect(maxmind.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(fetchCall(1).url).toBe(serviceUrl('city', '8.8.8.8'))
  })

  it('returns a copy, so a caller mutating a result cannot poison the cache', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider()

    const first = await maxmind.lookup('8.8.8.8')
    if (first) first.city = 'Mutated'

    await expect(maxmind.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
  })

  it('looks an address up again once its TTL has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    mockFetch.mockImplementation(async () => jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider({ cache: { ttlMs: 60_000 } })

    await maxmind.lookup('8.8.8.8')
    vi.setSystemTime(new Date('2026-12-17T12:00:59Z'))
    await maxmind.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-12-17T12:01:00Z'))
    await maxmind.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('evicts the least recently used address beyond maxEntries', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { country: { iso_code: 'US' } }))
    const maxmind = createProvider({ cache: { maxEntries: 1 } })

    await maxmind.lookup('8.8.8.8')
    await maxmind.lookup('1.1.1.1')
    await maxmind.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('can be turned off and cleared', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, GOOGLE_RECORD))

    const uncached = createProvider({ cache: false })
    await uncached.lookup('8.8.8.8')
    await uncached.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(2)

    const cached = createProvider()
    await cached.lookup('8.8.8.8')
    cached.clearCache()
    await cached.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(4)
    uncached.clearCache() // a no-op without a cache
  })

  it('never caches a failure', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(500, { code: 'SERVER_ERROR' }))
      .mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider()

    await expect(maxmind.lookup('8.8.8.8')).rejects.toBeInstanceOf(MaxMindApiError)
    await expect(maxmind.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shares one request between concurrent lookups of the same address', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider({ cache: false })

    const results = await Promise.all([
      maxmind.lookup('8.8.8.8'),
      maxmind.lookup('::ffff:8.8.8.8'),
      maxmind.lookup('8.8.8.8'),
    ])

    expect(results).toEqual([GOOGLE_LOCATION, GOOGLE_LOCATION, GOOGLE_LOCATION])
    expect(results[0]).not.toBe(results[1])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('shares a failure with concurrent lookups, then retries afresh', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const maxmind = createProvider()

    const settled = await Promise.allSettled([maxmind.lookup('8.8.8.8'), maxmind.lookup('8.8.8.8')])
    expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    await expect(maxmind.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('errors', () => {
  it('throws an untagged MaxMindApiError for rejected credentials and reports the class', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, {
        code: 'AUTHORIZATION_INVALID',
        error: 'You have supplied an invalid MaxMind account ID and/or license key.',
      }),
    )

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MaxMindApiError)
    expect(error).toMatchObject({
      name: 'MaxMindApiError',
      status: 401,
      code: 'AUTHORIZATION_INVALID',
      body: { code: 'AUTHORIZATION_INVALID' },
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(String(error)).toContain('MaxMind API error 401 (AUTHORIZATION_INVALID)')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ip-geolocation-maxmind',
      operation: 'lookup',
      error: { name: 'MaxMindHttp401' },
      detail: 'AUTHORIZATION_INVALID',
    })
  })

  it.each([
    [402, 'INSUFFICIENT_FUNDS'],
    [403, 'PERMISSION_REQUIRED'],
    [400, 'IP_ADDRESS_INVALID'],
  ])('rejects a %d %s', async (status, code) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(status, { code, error: 'x' }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({ status, code })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: `MaxMindHttp${status}` }, detail: code }),
    )
  })

  it('keeps the start of a non-JSON error body and ignores a code that is not MaxMind’s', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))
      .mockResolvedValueOnce(jsonResponse(400, { code: 'quota for 8.8.8.8 exceeded' }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({
      status: 502,
      code: undefined,
      body: '<html>Bad Gateway</html>',
    })
    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({
      status: 400,
      code: undefined,
    })
    expect(trackBondFailure).toHaveBeenNthCalledWith(1, {
      bond: 'ip-geolocation-maxmind',
      operation: 'lookup',
      error: { name: 'MaxMindHttp502' },
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain('8.8.8.8')
  })

  it.each([
    ['plain text', new Response('ok', { status: 200 })],
    ['an empty body', new Response('', { status: 200 })],
    ['a JSON array', jsonResponse(200, ['8.8.8.8'])],
  ])('rejects a 200 with %s as MaxMindInvalidResponse', async (_label, response) => {
    mockFetch.mockResolvedValueOnce(response)

    await expect(createProvider().lookup('8.8.8.8')).rejects.toBeInstanceOf(MaxMindApiError)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'MaxMindInvalidResponse' } }),
    )
  })

  it('wraps a network failure, keeping the cause', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MaxMindApiError)
    expect(error).toMatchObject({ status: undefined, cause })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'MaxMindNetworkError' } }),
    )
  })

  it('treats a refused redirect as a network failure', async () => {
    mockFetch.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    )

    await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(
      'MaxMind request failed before a response arrived',
    )
  })

  it('reports a timeout as its own class', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(
      `MaxMind request timed out after ${MAXMIND_TIMEOUT_MS} ms`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'MaxMindTimeout' } }),
    )
  })

  it('never puts the address or the credentials in an error message or telemetry', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        code: 'IP_ADDRESS_INVALID',
        error: 'The value "8.8.8.8" is not a valid IP address.',
      }),
    )

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(String(error)).not.toContain('8.8.8.8')
    expect(String(error)).not.toContain(LICENSE_KEY)
    const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
    expect(reported).not.toContain('8.8.8.8')
    expect(reported).not.toContain(LICENSE_KEY)
    expect(reported).not.toContain(ACCOUNT_ID)
  })
})

describe('with the core accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('serves lookupIp and lookupIpBatch once bonded, one request per distinct public address', async () => {
    setProvider(provider)
    mockFetch.mockImplementation(async () => jsonResponse(200, GOOGLE_RECORD))

    await expect(lookupIp('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    await expect(
      lookupIpBatch(['8.8.8.8', '::ffff:8.8.8.8', '192.168.0.1', 'garbage', '1.1.1.1']),
    ).resolves.toEqual({
      '8.8.8.8': GOOGLE_LOCATION,
      '::ffff:8.8.8.8': GOOGLE_LOCATION,
      '192.168.0.1': { ip: '192.168.0.1', isBogon: true },
      garbage: null,
      '1.1.1.1': { ...GOOGLE_LOCATION, ip: '1.1.1.1' },
    })
    expect(mockFetch.mock.calls.map(([input]) => String(input))).toEqual([
      serviceUrl('city', '8.8.8.8'),
      serviceUrl('city', '1.1.1.1'),
    ])
  })
})
