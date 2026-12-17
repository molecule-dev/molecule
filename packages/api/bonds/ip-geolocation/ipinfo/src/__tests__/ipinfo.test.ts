/**
 * Tests for the IPinfo IP geolocation provider and its HTTP client.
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
  fetchIpinfo,
  fetchIpinfoBatch,
  ipGeolocationIpinfoSecretDefinitions,
  IPINFO_BATCH_LIMIT,
  IPINFO_BATCH_TIMEOUT_MS,
  IPINFO_DEFAULT_BASE_URL,
  IPINFO_TIMEOUT_MS,
  IpinfoApiError,
  provider,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const TOKEN = 'test-ipinfo-token'

/** IPinfo's record for 8.8.8.8. */
const GOOGLE_RECORD = {
  ip: '8.8.8.8',
  hostname: 'dns.google',
  city: 'Mountain View',
  region: 'California',
  country: 'US',
  loc: '37.4056,-122.0775',
  org: 'AS15169 Google LLC',
  postal: '94043',
  timezone: 'America/Los_Angeles',
  anycast: true,
}

/** What the provider resolves for `GOOGLE_RECORD`. */
const GOOGLE_LOCATION = {
  ip: '8.8.8.8',
  country: 'United States',
  countryCode: 'US',
  region: 'California',
  city: 'Mountain View',
  postalCode: '94043',
  latitude: 37.4056,
  longitude: -122.0775,
  timezone: 'America/Los_Angeles',
  asn: 'AS15169',
  org: 'Google LLC',
  isBogon: false,
}

/**
 * Builds a JSON `Response` the way IPinfo answers.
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
 * @returns The URL as a string, the init, and its headers.
 */
const fetchCall = (index = 0): { url: string; init: RequestInit; headers: Headers } => {
  const call = mockFetch.mock.calls[index]
  expect(call).toBeDefined()
  const [input, init = {}] = call
  return { url: String(input), init, headers: new Headers(init.headers) }
}

/**
 * Reads the JSON array a batch request sent.
 * @param init - The fetch init.
 * @returns The addresses in the request body.
 */
const batchBody = (init: RequestInit | undefined): string[] => {
  const parsed: unknown = JSON.parse(String(init?.body))
  expect(Array.isArray(parsed)).toBe(true)
  return Array.isArray(parsed) ? parsed.map(String) : []
}

/** Answers every batch request with `{ ip, country: 'US' }` per address. */
const answerBatches = (): void => {
  mockFetch.mockImplementation(async (_input, init) =>
    jsonResponse(200, Object.fromEntries(batchBody(init).map((ip) => [ip, { ip, country: 'US' }]))),
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('IPINFO_TOKEN', TOKEN)
  vi.stubEnv('IPINFO_BASE_URL', '')
  provider.clearCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('secrets', () => {
  it('registers IPINFO_TOKEN (required) and IPINFO_BASE_URL (optional)', () => {
    expect(getSecretDefinition('IPINFO_TOKEN')).toMatchObject({ required: true })
    expect(getSecretDefinition('IPINFO_BASE_URL')).toMatchObject({ required: false })
    expect(ipGeolocationIpinfoSecretDefinitions.map((definition) => definition.key)).toEqual([
      'IPINFO_TOKEN',
      'IPINFO_BASE_URL',
    ])
  })
})

describe('configuration', () => {
  it.each(['8.8.8.8', '127.0.0.1', 'not-an-ip'])(
    'rejects lookup(%j) with a tagged config error while IPINFO_TOKEN is unset',
    async (ip) => {
      vi.stubEnv('IPINFO_TOKEN', '')

      const error: unknown = await createProvider()
        .lookup(ip)
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/IPINFO_TOKEN/)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('rejects lookupBatch with the config error too, even for no addresses', async () => {
    vi.stubEnv('IPINFO_TOKEN', '   ')

    await expect(createProvider().lookupBatch([])).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    await expect(fetchIpinfoBatch([])).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the token on each lookup and trims the newline a secret file leaves', async () => {
    vi.stubEnv('IPINFO_TOKEN', `${TOKEN}\n`)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider().lookup('8.8.8.8')

    expect(fetchCall().headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('honors IPINFO_BASE_URL, trimming a trailing slash', async () => {
    vi.stubEnv('IPINFO_BASE_URL', 'https://egress.example.com/ipinfo/')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider().lookup('8.8.8.8')

    expect(fetchCall().url).toBe('https://egress.example.com/ipinfo/8.8.8.8')
  })

  it.each([
    'ipinfo.io',
    'ftp://ipinfo.io',
    'https://ipinfo.io/?token=abc',
    'https://ipinfo.io/#x',
    'https://' + 'user:pass' + '@ipinfo.io',
  ])('rejects the IPINFO_BASE_URL %j without sending anything', async (baseUrl) => {
    vi.stubEnv('IPINFO_BASE_URL', baseUrl)

    await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(/IPINFO_BASE_URL/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([
    { cache: { maxEntries: 0 } },
    { cache: { ttlMs: -1 } },
    { timeoutMs: 0 },
    { batchTimeoutMs: Number.NaN },
  ])('createProvider(%j) throws a RangeError', (options) => {
    expect(() => createProvider(options)).toThrow(RangeError)
  })
})

describe('lookup', () => {
  it("is named 'ipinfo'", () => {
    expect(provider.name).toBe('ipinfo')
    expect(createProvider().name).toBe('ipinfo')
  })

  it('GETs /<ip> with a Bearer token, JSON accept, refused redirects and a timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await expect(createProvider().lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)

    const { url, init, headers } = fetchCall()
    expect(url).toBe(`${IPINFO_DEFAULT_BASE_URL}/8.8.8.8`)
    expect(url).not.toContain(TOKEN)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.body).toBeUndefined()
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('accept')).toBe('application/json')
    expect(timeout).toHaveBeenCalledWith(IPINFO_TIMEOUT_MS)
  })

  it('uses the timeoutMs option', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await createProvider({ timeoutMs: 2_500 }).lookup('8.8.8.8')

    expect(timeout).toHaveBeenCalledWith(2_500)
  })

  it.each([
    ['2001:4860:4860:0:0:0:0:8888', '2001:4860:4860::8888'],
    ['::ffff:8.8.8.8', '8.8.8.8'],
    [' 8.8.8.8 ', '8.8.8.8'],
  ])('looks %j up as the canonical %j', async (input, canonical) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { ip: canonical, country: 'US' }))

    const location = await createProvider().lookup(input)

    expect(fetchCall().url).toBe(`${IPINFO_DEFAULT_BASE_URL}/${canonical}`)
    expect(location).toMatchObject({ ip: canonical, countryCode: 'US', isBogon: false })
  })

  it.each([
    '',
    '  ',
    'unknown',
    'me',
    '../me',
    '..%2Fme',
    '8.8.8.8?token=leak',
    '8.8.8.8/org',
    '8.8.8.8#frag',
    '8.8.8.8:443',
    '[2001:4860:4860::8888]',
    '8.8.8.8, 10.0.0.1',
    'batch',
    'http://evil.example.com',
  ])('resolves null for %j without a request', async (input) => {
    await expect(createProvider().lookup(input)).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['../me', '8.8.8.8/org', 'me', '::ffff:8.8.8.8 '])(
    'fetchIpinfo refuses %j with a TypeError before building a URL',
    async (input) => {
      await expect(fetchIpinfo(input)).rejects.toThrow(TypeError)
      await expect(fetchIpinfoBatch([input])).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})

describe('bogons', () => {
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

  it('treats a record IPinfo marks bogon like a local bogon', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { ip: '192.88.99.1', bogon: true }))

    await expect(createProvider().lookup('192.88.99.1')).resolves.toEqual({
      ip: '192.88.99.1',
      isBogon: true,
    })
    await expect(createProvider({ bogons: 'null' }).lookup('192.88.99.1')).resolves.toBeNull()
  })
})

describe('cache', () => {
  it('answers a repeat lookup — in any notation — from the cache', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider()

    await ipinfo.lookup('8.8.8.8')
    await expect(ipinfo.lookup('::ffff:8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('returns a copy, so a caller mutating a result cannot poison the cache', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider()

    const first = await ipinfo.lookup('8.8.8.8')
    if (first) first.city = 'Mutated'

    await expect(ipinfo.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
  })

  it('looks an address up again once its TTL has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    mockFetch.mockImplementation(async () => jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider({ cache: { ttlMs: 60_000 } })

    await ipinfo.lookup('8.8.8.8')
    vi.setSystemTime(new Date('2026-12-17T12:00:59Z'))
    await ipinfo.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-12-17T12:01:00Z'))
    await ipinfo.lookup('8.8.8.8')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('evicts the least recently used address beyond maxEntries', async () => {
    mockFetch.mockImplementation(async (input) =>
      jsonResponse(200, { ip: String(input).split('/').pop(), country: 'US' }),
    )
    const ipinfo = createProvider({ cache: { maxEntries: 1 } })

    await ipinfo.lookup('8.8.8.8')
    await ipinfo.lookup('1.1.1.1')
    await ipinfo.lookup('8.8.8.8')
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
  })

  it('never caches a failure', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(500, { status: 500 }))
      .mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider()

    await expect(ipinfo.lookup('8.8.8.8')).rejects.toBeInstanceOf(IpinfoApiError)
    await expect(ipinfo.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shares one request between concurrent lookups of the same address', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider({ cache: false })

    const results = await Promise.all([
      ipinfo.lookup('8.8.8.8'),
      ipinfo.lookup('::ffff:8.8.8.8'),
      ipinfo.lookup('8.8.8.8'),
    ])

    expect(results).toEqual([GOOGLE_LOCATION, GOOGLE_LOCATION, GOOGLE_LOCATION])
    expect(results[0]).not.toBe(results[1])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('shares a failure with concurrent lookups, then retries afresh', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(429, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider()

    const settled = await Promise.allSettled([ipinfo.lookup('8.8.8.8'), ipinfo.lookup('8.8.8.8')])
    expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    await expect(ipinfo.lookup('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})

describe('errors', () => {
  it('throws an untagged IpinfoApiError for a rejected token and reports the class', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(403, {
        status: 403,
        error: {
          title: 'Unknown token',
          message: "Please ensure you've entered your token correctly.",
        },
      }),
    )

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(IpinfoApiError)
    expect(error).toMatchObject({ name: 'IpinfoApiError', status: 403, title: 'Unknown token' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(String(error)).toContain('IPinfo API error 403 (Unknown token)')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ip-geolocation-ipinfo',
      operation: 'lookup',
      error: { name: 'IpinfoHttp403' },
      detail: 'Unknown token',
    })
  })

  it('reads the title of an older string-shaped error body', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(429, { error: 'Rate limit exceeded' }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({
      status: 429,
      title: 'Rate limit exceeded',
    })
  })

  it('keeps the start of a non-JSON error body', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toMatchObject({
      status: 502,
      title: undefined,
      body: '<html>Bad Gateway</html>',
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'IpinfoHttp502' } }),
    )
  })

  it.each([
    ['plain text', new Response('ok', { status: 200 })],
    ['an empty body', new Response('', { status: 200 })],
    ['a JSON array', jsonResponse(200, ['8.8.8.8'])],
  ])('rejects a 200 with %s as IpinfoInvalidResponse', async (_label, response) => {
    mockFetch.mockResolvedValueOnce(response)

    await expect(createProvider().lookup('8.8.8.8')).rejects.toBeInstanceOf(IpinfoApiError)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'IpinfoInvalidResponse' } }),
    )
  })

  it('wraps a network failure, keeping the cause', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(IpinfoApiError)
    expect(error).toMatchObject({ status: undefined, cause })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'IpinfoNetworkError' } }),
    )
  })

  it('reports a timeout as its own class', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

    await expect(createProvider().lookup('8.8.8.8')).rejects.toThrow(
      `IPinfo request timed out after ${IPINFO_TIMEOUT_MS} ms`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'IpinfoTimeout' } }),
    )
  })

  it('never puts the address or the token in an error message or telemetry', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(429, { status: 429, error: { title: 'Rate limit exceeded' } }),
    )

    const error: unknown = await createProvider()
      .lookup('8.8.8.8')
      .catch((caught: unknown) => caught)

    expect(String(error)).not.toContain('8.8.8.8')
    expect(String(error)).not.toContain(TOKEN)
    const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
    expect(reported).not.toContain('8.8.8.8')
    expect(reported).not.toContain(TOKEN)
  })
})

describe('lookupBatch', () => {
  it('POSTs the distinct canonical addresses to /batch and keys results by input', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        '8.8.8.8': GOOGLE_RECORD,
        '2001:4860:4860::8888': { ip: '2001:4860:4860::8888', country: 'US' },
      }),
    )

    const result = await createProvider().lookupBatch([
      'garbage',
      '8.8.8.8',
      '10.0.0.1',
      '::ffff:8.8.8.8',
      '2001:4860:4860:0:0:0:0:8888',
      '8.8.8.8',
    ])

    const { url, init, headers } = fetchCall()
    expect(url).toBe(`${IPINFO_DEFAULT_BASE_URL}/batch`)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('content-type')).toBe('application/json')
    expect(batchBody(init)).toEqual(['8.8.8.8', '2001:4860:4860::8888'])
    expect(timeout).toHaveBeenCalledWith(IPINFO_BATCH_TIMEOUT_MS)

    expect(Object.keys(result)).toEqual([
      'garbage',
      '8.8.8.8',
      '10.0.0.1',
      '::ffff:8.8.8.8',
      '2001:4860:4860:0:0:0:0:8888',
    ])
    expect(result).toEqual({
      garbage: null,
      '8.8.8.8': GOOGLE_LOCATION,
      '10.0.0.1': { ip: '10.0.0.1', isBogon: true },
      '::ffff:8.8.8.8': GOOGLE_LOCATION,
      '2001:4860:4860:0:0:0:0:8888': {
        ip: '2001:4860:4860::8888',
        country: 'United States',
        countryCode: 'US',
        isBogon: false,
      },
    })
    expect(result['8.8.8.8']).not.toBe(result['::ffff:8.8.8.8'])
  })

  it('sends nothing when every address is answered locally or from the cache', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))
    const ipinfo = createProvider()
    await ipinfo.lookup('8.8.8.8')

    await expect(ipinfo.lookupBatch(['8.8.8.8', '127.0.0.1', 'nope'])).resolves.toEqual({
      '8.8.8.8': GOOGLE_LOCATION,
      '127.0.0.1': { ip: '127.0.0.1', isBogon: true },
      nope: null,
    })
    await expect(ipinfo.lookupBatch([])).resolves.toEqual({})
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('fills the cache for later single lookups', async () => {
    answerBatches()
    const ipinfo = createProvider()

    await ipinfo.lookupBatch(['8.8.8.8', '1.1.1.1'])
    await expect(ipinfo.lookup('1.1.1.1')).resolves.toMatchObject({ countryCode: 'US' })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it(`splits more than ${IPINFO_BATCH_LIMIT} addresses into sequential requests`, async () => {
    answerBatches()
    const ips = Array.from({ length: 2_500 }, (_, index) => `8.8.${index >> 8}.${index & 0xff}`)

    const result = await createProvider().lookupBatch(ips)

    expect(mockFetch.mock.calls.map(([, init]) => batchBody(init).length)).toEqual([
      1000, 1000, 500,
    ])
    expect(Object.keys(result)).toHaveLength(2_500)
    expect(Object.values(result).every((location) => location?.countryCode === 'US')).toBe(true)
  })

  it('resolves null for an entry IPinfo left out or answered with an error, and reports it', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        '8.8.8.8': GOOGLE_RECORD,
        '9.9.9.9': { error: { title: 'Wrong ip', message: 'Please provide a valid IP address' } },
      }),
    )

    await expect(createProvider().lookupBatch(['8.8.8.8', '9.9.9.9', '1.1.1.1'])).resolves.toEqual({
      '8.8.8.8': GOOGLE_LOCATION,
      '9.9.9.9': null,
      '1.1.1.1': null,
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'ip-geolocation-ipinfo',
      operation: 'lookupBatch',
      error: { name: 'IpinfoBatchEntryError' },
      detail: 'Wrong ip',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'ip-geolocation-ipinfo',
      operation: 'lookupBatch',
      error: { name: 'IpinfoBatchEntryMissing' },
    })
  })

  it('applies the bogon policy to batch results', async () => {
    await expect(
      createProvider({ bogons: 'null' }).lookupBatch(['10.0.0.1', '::1']),
    ).resolves.toEqual({ '10.0.0.1': null, '::1': null })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects the whole batch when IPinfo answers with an error', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(429, { status: 429, error: { title: 'Rate limit exceeded' } }),
    )

    await expect(createProvider().lookupBatch(['8.8.8.8'])).rejects.toMatchObject({
      name: 'IpinfoApiError',
      status: 429,
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'lookupBatch', error: { name: 'IpinfoHttp429' } }),
    )
  })

  it('stores a __proto__ input as an own key instead of touching the prototype', async () => {
    const result = await createProvider().lookupBatch(['__proto__'])

    expect(Object.hasOwn(result, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
  })

  it(`fetchIpinfoBatch refuses more than ${IPINFO_BATCH_LIMIT} addresses`, async () => {
    const ips = Array.from(
      { length: IPINFO_BATCH_LIMIT + 1 },
      (_, index) => `8.8.${index >> 8}.${index & 0xff}`,
    )

    await expect(fetchIpinfoBatch(ips)).rejects.toThrow(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('with the core accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('serves lookupIp and lookupIpBatch once bonded', async () => {
    setProvider(provider)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, GOOGLE_RECORD))

    await expect(lookupIp('8.8.8.8')).resolves.toEqual(GOOGLE_LOCATION)
    await expect(lookupIpBatch(['8.8.8.8', '192.168.0.1'])).resolves.toEqual({
      '8.8.8.8': GOOGLE_LOCATION,
      '192.168.0.1': { ip: '192.168.0.1', isBogon: true },
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
