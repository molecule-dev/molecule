import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  AMPLITUDE_DEFAULT_BASE_URL,
  AMPLITUDE_EU_BASE_URL,
  AMPLITUDE_PATHS,
  AmplitudeApiError,
  amplitudeBaseUrl,
  identifyGroups,
  identifyUsers,
  resolveAmplitudeConfig,
  retryAfterMs,
  safeStringify,
  uploadEvents,
} from '../transport.js'

const mockFetch = vi.fn<typeof fetch>()
const KEY = 'amp-key-0123456789'

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers })

const okUpload = (): Response =>
  json({ code: 200, events_ingested: 2, payload_size_bytes: 120, server_upload_time: 1_700 })

/** The URL and init of the nth fetch call. */
const call = (n = 0): { url: string; init: RequestInit } => {
  const [url, init] = mockFetch.mock.calls[n]
  return { url: String(url), init: init ?? {} }
}

const jsonBody = (n = 0): Record<string, unknown> =>
  JSON.parse(String(call(n).init.body)) as Record<string, unknown>

const formBody = (n = 0): URLSearchParams => new URLSearchParams(String(call(n).init.body))

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('AMPLITUDE_API_KEY', KEY)
  vi.stubEnv('AMPLITUDE_BASE_URL', '')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('uploadEvents', () => {
  it('POSTs { api_key, events } as JSON to the HTTP V2 endpoint and returns the summary', async () => {
    mockFetch.mockResolvedValue(okUpload())
    const events = [
      { event_type: 'order.placed', user_id: 'user_123', insert_id: 'i-1', time: 1 },
      { event_type: 'Page Viewed', device_id: 'device-abc', insert_id: 'i-2', time: 2 },
    ]

    const result = await uploadEvents(events)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(call().url).toBe('https://api2.amplitude.com/2/httpapi')
    expect(call().init.method).toBe('POST')
    expect(call().init.redirect).toBe('error')
    expect(call().init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(call().init.signal).toBeInstanceOf(AbortSignal)
    expect(jsonBody()).toEqual({ api_key: KEY, events })
    expect(result).toEqual({
      code: 200,
      events_ingested: 2,
      payload_size_bytes: 120,
      server_upload_time: 1_700,
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('sends options.min_id_length only when minIdLength is set', async () => {
    mockFetch.mockImplementation(async () => okUpload())
    await uploadEvents([{ event_type: 'x', user_id: '42' }], { minIdLength: 1 })
    await uploadEvents([{ event_type: 'x', user_id: 'user_42' }])
    expect(jsonBody(0).options).toEqual({ min_id_length: 1 })
    expect(jsonBody(1)).not.toHaveProperty('options')
  })

  it('falls back to defaults when the success body is not the documented JSON', async () => {
    mockFetch.mockResolvedValue(new Response('success', { status: 200 }))
    await expect(uploadEvents([{ event_type: 'x', user_id: 'user_1' }])).resolves.toEqual({
      code: 200,
      events_ingested: 1,
      payload_size_bytes: 0,
      server_upload_time: 0,
    })
  })

  it('sends nothing for an empty list', async () => {
    await expect(uploadEvents([])).resolves.toMatchObject({ events_ingested: 0 })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('serializes bigints instead of throwing', async () => {
    mockFetch.mockResolvedValue(okUpload())
    await uploadEvents([
      { event_type: 'x', user_id: 'user_1', event_properties: { big: BigInt(7) } },
    ])
    expect(jsonBody().events).toEqual([
      { event_type: 'x', user_id: 'user_1', event_properties: { big: '7' } },
    ])
  })

  it('uses an injected fetch instead of the global one', async () => {
    const injected = vi.fn<typeof fetch>().mockResolvedValue(okUpload())
    await uploadEvents([{ event_type: 'x', user_id: 'user_1' }], { fetch: injected })
    expect(injected).toHaveBeenCalledTimes(1)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('configuration', () => {
  it('rejects with a config.notConfigured error naming AMPLITUDE_API_KEY, without a request', async () => {
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    const error = await uploadEvents([{ event_type: 'x', user_id: 'user_1' }]).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('AMPLITUDE_API_KEY')
    expect((error as Error).message).toContain('https://amplitude.com/docs/apis/authentication')
    await expect(identifyUsers([{ user_id: 'user_1' }])).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    await expect(
      identifyGroups([{ group_type: 'company', group_value: 'acme', group_properties: {} }]),
    ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reads the key on every call, so a key set after import is used', async () => {
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    await expect(uploadEvents([{ event_type: 'x', user_id: 'user_1' }])).rejects.toThrow(
      'AMPLITUDE_API_KEY',
    )
    vi.stubEnv('AMPLITUDE_API_KEY', 'late-key-123')
    mockFetch.mockResolvedValue(okUpload())
    await uploadEvents([{ event_type: 'x', user_id: 'user_1' }])
    expect(jsonBody().api_key).toBe('late-key-123')
  })

  it('an explicit apiKey option beats the env var', () => {
    expect(resolveAmplitudeConfig({ apiKey: 'opt-key' }).apiKey).toBe('opt-key')
    expect(resolveAmplitudeConfig().apiKey).toBe(KEY)
  })

  it('honors AMPLITUDE_BASE_URL (the EU host) on every endpoint', async () => {
    vi.stubEnv('AMPLITUDE_BASE_URL', AMPLITUDE_EU_BASE_URL)
    mockFetch.mockImplementation(async () => okUpload())
    await uploadEvents([{ event_type: 'x', user_id: 'user_1' }])
    await identifyUsers([{ user_id: 'user_1' }])
    await identifyGroups([{ group_type: 'company', group_value: 'acme', group_properties: {} }])
    expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.eu.amplitude.com/2/httpapi',
      'https://api.eu.amplitude.com/identify',
      'https://api.eu.amplitude.com/groupidentify',
    ])
  })

  it('trims trailing slashes and a pasted endpoint path; the baseUrl option beats the env var', () => {
    vi.stubEnv('AMPLITUDE_BASE_URL', 'https://proxy.example.com/amp/2/httpapi/')
    expect(amplitudeBaseUrl()).toBe('https://proxy.example.com/amp')
    expect(amplitudeBaseUrl('https://api.eu.amplitude.com/identify')).toBe(AMPLITUDE_EU_BASE_URL)
    expect(amplitudeBaseUrl('https://api2.amplitude.com///')).toBe(AMPLITUDE_DEFAULT_BASE_URL)
    vi.stubEnv('AMPLITUDE_BASE_URL', '')
    expect(amplitudeBaseUrl()).toBe(AMPLITUDE_DEFAULT_BASE_URL)
    expect(AMPLITUDE_PATHS).toEqual({
      upload: '/2/httpapi',
      identify: '/identify',
      groupidentify: '/groupidentify',
    })
  })

  it('rejects a base URL that is not an http(s) URL, naming a valid one', async () => {
    vi.stubEnv('AMPLITUDE_BASE_URL', 'api2.amplitude.com')
    await expect(uploadEvents([{ event_type: 'x', user_id: 'user_1' }])).rejects.toThrow(
      /AMPLITUDE_BASE_URL must be an http\(s\) origin such as https:\/\/api2\.amplitude\.com/,
    )
    expect(() => amplitudeBaseUrl('ftp://example.com')).toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('identifyUsers / identifyGroups', () => {
  it('POSTs a form with api_key and the JSON identification array to /identify', async () => {
    mockFetch.mockResolvedValue(new Response('success', { status: 200 }))
    const identification = [
      { user_id: 'user_1', user_properties: { $set: { plan: 'pro', email: 'a@b.co' } } },
    ]
    await identifyUsers(identification)
    expect(call().url).toBe('https://api2.amplitude.com/identify')
    expect(call().init.method).toBe('POST')
    expect(call().init.headers).toMatchObject({
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    expect(formBody().get('api_key')).toBe(KEY)
    expect(JSON.parse(formBody().get('identification') ?? '')).toEqual(identification)
  })

  it('POSTs group updates to /groupidentify', async () => {
    mockFetch.mockResolvedValue(new Response('success', { status: 200 }))
    const identification = [
      { group_type: 'company', group_value: 'acme', group_properties: { $set: { seats: 5 } } },
    ]
    await identifyGroups(identification)
    expect(call().url).toBe('https://api2.amplitude.com/groupidentify')
    expect(JSON.parse(formBody().get('identification') ?? '')).toEqual(identification)
  })

  it('sends nothing for empty lists', async () => {
    await identifyUsers([])
    await identifyGroups([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('a refused identify throws AmplitudeApiError and reports the identify operation', async () => {
    mockFetch.mockResolvedValue(new Response('missing user_id or device_id', { status: 400 }))
    const error = await identifyUsers([{ user_properties: {} }]).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(AmplitudeApiError)
    expect(error).toMatchObject({ operation: 'identify', status: 400, code: undefined })
    expect((error as Error).message).toContain('missing user_id or device_id')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-amplitude',
      operation: 'identify',
      error: { name: 'AmplitudeHttp400' },
    })
  })
})

describe('vendor errors', () => {
  it('a 400 throws AmplitudeApiError with status, code and body, the key redacted, untagged for middleware', async () => {
    mockFetch.mockResolvedValue(
      json(
        {
          code: 400,
          error: `Invalid API key: ${KEY}`,
          events_with_invalid_fields: { time: [1, 'x'] },
          events_with_missing_fields: { event_type: [0] },
          events_with_invalid_id_lengths: { user_id: [2] },
          silenced_events: [3],
          missing_field: 'api_key',
        },
        400,
      ),
    )
    const error = await uploadEvents([{ event_type: 'x', user_id: 'user_1' }]).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(AmplitudeApiError)
    const apiError = error as AmplitudeApiError
    expect(apiError.name).toBe('AmplitudeApiError')
    expect(apiError.status).toBe(400)
    expect(apiError.code).toBe('Invalid API key: [redacted]')
    expect(apiError.message).toBe(
      'Amplitude upload request failed with 400: Invalid API key: [redacted]',
    )
    expect(apiError.message).not.toContain(KEY)
    expect(apiError.body).toEqual({
      code: 400,
      error: 'Invalid API key: [redacted]',
      missing_field: 'api_key',
      events_with_invalid_fields: { time: [1] },
      events_with_missing_fields: { event_type: [0] },
      events_with_invalid_id_lengths: { user_id: [2] },
      silenced_events: [3],
    })
    expect(apiError).not.toHaveProperty('statusCode')
    expect(apiError).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-amplitude',
      operation: 'upload',
      error: { name: 'AmplitudeHttp400' },
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(KEY)
  })

  it('a 5xx with a non-JSON body quotes the body and reports the status class', async () => {
    mockFetch.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))
    const error = await uploadEvents([{ event_type: 'x', user_id: 'user_1' }]).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
    expect((error as Error).message).toContain('<html>bad gateway</html>')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'AmplitudeHttp502' } }),
    )
  })

  it('an empty error body says so', async () => {
    mockFetch.mockResolvedValue(new Response('', { status: 503 }))
    await expect(uploadEvents([{ event_type: 'x', user_id: 'user_1' }])).rejects.toThrow(
      'Amplitude upload request failed with 503: no response body',
    )
  })

  it('a 429 carries the Retry-After wait and the throttled indexes', async () => {
    mockFetch.mockResolvedValue(
      json({ code: 429, error: 'Too many requests', throttled_events: [0] }, 429, {
        'retry-after': '3',
      }),
    )
    const error = await uploadEvents([{ event_type: 'x', user_id: 'user_1' }]).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toMatchObject({
      status: 429,
      retryAfterMs: 3_000,
      body: { throttled_events: [0] },
    })
  })

  it('a network failure is reported with the thrown error, then rethrown', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(failure)
    await expect(uploadEvents([{ event_type: 'x', user_id: 'user_1' }])).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-amplitude',
      operation: 'upload',
      error: failure,
    })
  })

  it('a request past timeoutMs is aborted with a TimeoutError and reported', async () => {
    vi.useFakeTimers()
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )
    const pending = uploadEvents([{ event_type: 'x', user_id: 'user_1' }], {
      timeoutMs: 1_000,
    }).catch((thrown: unknown) => thrown)
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await pending
    expect(error).toMatchObject({ name: 'TimeoutError' })
    expect((error as Error).message).toContain('timed out after 1000 ms')
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'upload', error }),
    )
  })

  it('clamps a huge timeoutMs instead of letting the timer overflow into an instant abort', async () => {
    // Real timers on purpose: Node fires a setTimeout above 2^31-1 ms after 1 ms.
    let aborted = false
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((resolve) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
          })
          setTimeout(() => resolve(okUpload()), 20)
        }),
    )
    await expect(
      uploadEvents([{ event_type: 'x', user_id: 'user_1' }], {
        timeoutMs: Number.MAX_SAFE_INTEGER,
        minIdLength: Number.NaN,
      }),
    ).resolves.toMatchObject({ code: 200 })
    expect(aborted).toBe(false)
    expect(jsonBody()).not.toHaveProperty('options')
  })

  it("the caller's own abort is not reported as a vendor failure", async () => {
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const controller = new AbortController()
    const pending = uploadEvents([{ event_type: 'x', user_id: 'user_1' }], {
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toThrow('aborted')
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})

describe('helpers', () => {
  it('retryAfterMs reads delta-seconds and HTTP dates, capped at 60 s', () => {
    expect(retryAfterMs('2')).toBe(2_000)
    expect(retryAfterMs('120')).toBe(60_000)
    expect(retryAfterMs('0')).toBe(0)
    expect(retryAfterMs(new Date(Date.now() + 5_000).toUTCString())).toBeGreaterThan(3_000)
    expect(retryAfterMs('soon')).toBeNull()
    expect(retryAfterMs(null)).toBeNull()
  })

  it('safeStringify handles errors, bigints and cycles, and returns null for a throwing toJSON', () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const out = JSON.parse(
      safeStringify({ err: new Error('nope'), n: BigInt(5), cyclic }) ?? '{}',
    ) as Record<string, Record<string, unknown> | string>
    expect(out.err).toMatchObject({ name: 'Error', message: 'nope' })
    expect(out.n).toBe('5')
    expect((out.cyclic as Record<string, unknown>).self).toBe('[Circular]')
    expect(
      safeStringify({
        toJSON() {
          throw new Error('boom')
        },
      }),
    ).toBeNull()
    expect(safeStringify(undefined)).toBeNull()
  })
})
