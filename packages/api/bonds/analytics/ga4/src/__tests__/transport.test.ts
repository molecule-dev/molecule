/**
 * Unit tests for the Measurement Protocol client: where requests go, what
 * they carry, how refusals are reported, and that the API secret never leaks.
 * `fetch` is mocked; `trackBondFailure` is mocked to observe failure telemetry.
 */
const { trackBondFailure } = vi.hoisted(() => ({ trackBondFailure: vi.fn() }))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  GA4_DEFAULT_BASE_URL,
  GA4_MAX_BODY_BYTES,
  GA4_MAX_EVENTS_PER_REQUEST,
  Ga4ApiError,
  Ga4ValidationError,
  getClient,
  resolveGa4Connection,
} from '../transport.js'
import type { Ga4CollectRequest, Ga4Event } from '../types.js'

/** A secret with characters that must be URL-encoded, to prove both copies are redacted. */
const SECRET = 'se/cr+et&x=1'
const ENCODED_SECRET = encodeURIComponent(SECRET)

const fetchMock = vi.fn<typeof fetch>()

/**
 * A fresh response per call (a body can be read only once).
 * @param status - HTTP status.
 * @param body - Response text.
 * @returns The response.
 */
const reply = (status: number, body: string | null = null): Response =>
  new Response(body, { status })

const answer = (status: number, body: string | null = null): void => {
  fetchMock.mockImplementation(() => Promise.resolve(reply(status, body)))
}

/** The URL and parsed JSON body of the n-th fetch call. */
const sentAt = (index = 0): { url: URL; init: RequestInit; body: Ga4CollectRequest } => {
  const call = fetchMock.mock.calls[index]
  if (!call) throw new Error(`fetch was not called ${index + 1} time(s)`)
  const [input, init = {}] = call
  return {
    url: new URL(String(input)),
    init,
    body: JSON.parse(String(init.body)) as Ga4CollectRequest,
  }
}

const event = (name: string, params?: Ga4Event['params']): Ga4Event => ({
  name,
  ...(params ? { params } : {}),
})

const request: Ga4CollectRequest = {
  client_id: '123.456',
  user_id: 'u_1',
  events: [event('order_placed', { value: 42, currency: 'USD' })],
}

/**
 * Captures what a promise rejects with.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GA4_MEASUREMENT_ID', 'G-TEST123')
  vi.stubEnv('GA4_API_SECRET', SECRET)
  vi.stubEnv('GA4_BASE_URL', undefined)
  answer(204)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fetchMock.mockReset()
  trackBondFailure.mockReset()
})

describe('resolveGa4Connection', () => {
  it('reads the measurement ID, API secret and default base URL from the environment', () => {
    expect(resolveGa4Connection()).toEqual({
      measurementId: 'G-TEST123',
      apiSecret: SECRET,
      baseUrl: GA4_DEFAULT_BASE_URL,
      timeoutMs: 10_000,
    })
  })

  it('reads the environment on every call, never at import time', () => {
    vi.stubEnv('GA4_MEASUREMENT_ID', 'G-LATER')
    expect(resolveGa4Connection().measurementId).toBe('G-LATER')
  })

  it('lets options win over the environment', () => {
    expect(
      resolveGa4Connection({
        measurementId: 'G-OPTION',
        apiSecret: 'option-secret',
        baseUrl: 'https://region1.google-analytics.com',
        timeoutMs: 2_500,
      }),
    ).toEqual({
      measurementId: 'G-OPTION',
      apiSecret: 'option-secret',
      baseUrl: 'https://region1.google-analytics.com',
      timeoutMs: 2_500,
    })
  })

  it('trims values, and lets a blank option fall through to the environment', () => {
    vi.stubEnv('GA4_MEASUREMENT_ID', '  G-ENV  ')
    expect(resolveGa4Connection({ measurementId: '   ', apiSecret: '' })).toMatchObject({
      measurementId: 'G-ENV',
      apiSecret: SECRET,
    })
  })

  it('throws the tagged config-missing error when GA4_MEASUREMENT_ID is unset', () => {
    vi.stubEnv('GA4_MEASUREMENT_ID', undefined)
    let thrown: unknown
    try {
      resolveGa4Connection()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    const { message } = thrown as Error
    expect(message).toContain('GA4_MEASUREMENT_ID is not set')
    expect(message).toContain('Google Analytics 4 tracking is disabled')
    // The registered definition supplies the actionable part.
    expect(message).toContain('Measurement ID')
    expect(message).toContain('https://analytics.google.com/analytics/web/')
  })

  it('throws the tagged config-missing error when GA4_API_SECRET is unset or blank', () => {
    vi.stubEnv('GA4_API_SECRET', '   ')
    expect(() => resolveGa4Connection()).toThrow(/GA4_API_SECRET is not set/)
    vi.stubEnv('GA4_API_SECRET', undefined)
    expect(() => resolveGa4Connection()).toThrow(
      expect.objectContaining({ statusCode: 503, errorKey: 'config.notConfigured' }),
    )
  })

  it.each([
    ['https://region1.google-analytics.com', 'https://region1.google-analytics.com'],
    ['https://region1.google-analytics.com///', 'https://region1.google-analytics.com'],
    ['https://www.google-analytics.com/mp/collect', 'https://www.google-analytics.com'],
    ['https://www.google-analytics.com/debug/mp/collect', 'https://www.google-analytics.com'],
    ['https://tag.example.com/proxy/', 'https://tag.example.com/proxy'],
    ['  http://localhost:8080  ', 'http://localhost:8080'],
  ])('takes GA4_BASE_URL=%j as %j', (value, expected) => {
    vi.stubEnv('GA4_BASE_URL', value)
    expect(resolveGa4Connection().baseUrl).toBe(expected)
  })

  it('prefers the baseUrl option over GA4_BASE_URL', () => {
    vi.stubEnv('GA4_BASE_URL', 'https://region1.google-analytics.com')
    expect(resolveGa4Connection({ baseUrl: 'https://tag.example.com' }).baseUrl).toBe(
      'https://tag.example.com',
    )
  })

  it.each([
    'region1.google-analytics.com',
    'ftp://www.google-analytics.com',
    'https://www.google-analytics.com?x=1',
    'https://www.google-analytics.com/#top',
    'https://' + 'admin:hunter2' + '@tag.example.com',
  ])('refuses the base URL %j without quoting it', (value) => {
    vi.stubEnv('GA4_BASE_URL', value)
    expect(() => resolveGa4Connection()).toThrow(/GA4_BASE_URL .* must be an http\(s\) URL/)
    expect(() => resolveGa4Connection()).not.toThrow(/hunter2/)
  })

  it.each([
    [undefined, 10_000],
    [5, 100],
    [2_500, 2_500],
    [Number.NaN, 10_000],
    [Number.POSITIVE_INFINITY, 10_000],
  ])('takes timeoutMs %s as %s', (timeoutMs, expected) => {
    expect(resolveGa4Connection({ timeoutMs }).timeoutMs).toBe(expected)
  })
})

describe('getClient().send', () => {
  it('returns one shared client', () => {
    expect(getClient()).toBe(getClient())
  })

  it('POSTs the request as JSON to /mp/collect with the encoded ID and secret', async () => {
    await expect(getClient().send(request)).resolves.toEqual({ status: 204 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const { url, init, body } = sentAt()
    expect(`${url.origin}${url.pathname}`).toBe('https://www.google-analytics.com/mp/collect')
    expect(url.searchParams.get('measurement_id')).toBe('G-TEST123')
    expect(url.searchParams.get('api_secret')).toBe(SECRET)
    expect(url.search).toContain(`api_secret=${ENCODED_SECRET}`)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(body).toEqual(request)
  })

  it('sends a request exactly as given: nothing is normalized', async () => {
    const raw: Ga4CollectRequest = { client_id: 'not-ga-format', events: [event('order.placed')] }
    await getClient().send(raw)
    expect(sentAt().body).toEqual(raw)
  })

  it('accepts a request with user properties and no events', async () => {
    const props: Ga4CollectRequest = {
      client_id: '1.2',
      user_properties: { plan: { value: 'pro' } },
    }
    await getClient().send(props)
    expect(sentAt().body).toEqual(props)
  })

  it('sends to GA4_BASE_URL when it is set', async () => {
    vi.stubEnv('GA4_BASE_URL', 'https://region1.google-analytics.com/')
    await getClient().send(request)
    const { url } = sentAt()
    expect(`${url.origin}${url.pathname}`).toBe('https://region1.google-analytics.com/mp/collect')
  })

  it('sends to the baseUrl / measurementId / apiSecret options over the environment', async () => {
    await getClient().send(request, {
      baseUrl: 'https://tag.example.com/proxy',
      measurementId: 'G-OTHER',
      apiSecret: 'other',
    })
    const { url } = sentAt()
    expect(`${url.origin}${url.pathname}`).toBe('https://tag.example.com/proxy/mp/collect')
    expect(url.searchParams.get('measurement_id')).toBe('G-OTHER')
    expect(url.searchParams.get('api_secret')).toBe('other')
  })

  it('rejects with the config-missing error and sends nothing when a secret is unset', async () => {
    vi.stubEnv('GA4_API_SECRET', undefined)
    await expect(getClient().send(request)).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('never hands fetch an unparseable URL, which would quote the API secret in its error', async () => {
    vi.stubEnv('GA4_BASE_URL', 'region1.google-analytics.com')
    const error = await rejection(getClient().send(request))
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toContain(SECRET)
    expect(String(error)).not.toContain(ENCODED_SECRET)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it(`refuses more than ${GA4_MAX_EVENTS_PER_REQUEST} events before sending anything`, async () => {
    const events = Array.from({ length: GA4_MAX_EVENTS_PER_REQUEST + 1 }, (_, i) => event(`e${i}`))
    await expect(getClient().send({ client_id: '1.2', events })).rejects.toThrow(RangeError)
    expect(fetchMock).not.toHaveBeenCalled()

    await getClient().send({ client_id: '1.2', events: events.slice(1) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it(`refuses a body of ${GA4_MAX_BODY_BYTES} bytes or more before sending anything`, async () => {
    const big: Ga4CollectRequest = {
      client_id: '1.2',
      events: [event('big', { blob: 'x'.repeat(GA4_MAX_BODY_BYTES) })],
    }
    await expect(getClient().send(big)).rejects.toThrow(/smaller than 130000 bytes/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  describe('a refused request', () => {
    it("throws a Ga4ApiError carrying Google's JSON error, with the secret removed", async () => {
      answer(
        403,
        JSON.stringify({
          error: {
            code: 403,
            message: `API secret ${SECRET} is invalid`,
            status: 'PERMISSION_DENIED',
          },
        }),
      )
      const error = await rejection(getClient().send(request))

      expect(error).toBeInstanceOf(Ga4ApiError)
      const apiError = error as Ga4ApiError
      expect(apiError.name).toBe('Ga4ApiError')
      expect(apiError.status).toBe(403)
      expect(apiError.code).toBe('PERMISSION_DENIED')
      expect(apiError.message).toBe(
        'Google Analytics 4 API error 403 (PERMISSION_DENIED): API secret [api_secret] is invalid',
      )
      expect(apiError.body).toEqual({
        error: {
          code: 403,
          message: 'API secret [api_secret] is invalid',
          status: 'PERMISSION_DENIED',
        },
      })
    })

    it('is NOT tagged with statusCode / errorKey, so the API middleware answers a generic 500', async () => {
      answer(
        400,
        JSON.stringify({ error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } }),
      )
      const error = await rejection(getClient().send(request))
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it("uses the <title> of Google's HTML error page, and never echoes the secret", async () => {
      answer(
        404,
        `<html><head><title>Error 404 (Not Found)!!1</title></head><body>The requested URL ` +
          `/mp/collect?measurement_id=G-TEST123&amp;api_secret=${ENCODED_SECRET} was not found.</body></html>`,
      )
      const error = await rejection(getClient().send(request))
      expect(error).toBeInstanceOf(Ga4ApiError)
      expect((error as Ga4ApiError).message).toBe(
        'Google Analytics 4 API error 404: Error 404 (Not Found)!!1',
      )
      expect((error as Ga4ApiError).body).toBeUndefined()
      expect((error as Ga4ApiError).code).toBeUndefined()
    })

    it('quotes a plain-text body with both copies of the secret redacted', async () => {
      answer(400, `bad request for ${SECRET} and ${ENCODED_SECRET}`)
      const error = await rejection(getClient().send(request))
      expect((error as Error).message).toBe(
        'Google Analytics 4 API error 400: bad request for [api_secret] and [api_secret]',
      )
    })

    it('falls through an empty <title> and quotes at most 300 characters of the body', async () => {
      answer(502, `<title></title>${'z'.repeat(400)}`)
      const { message } = (await rejection(getClient().send(request))) as Error
      expect(message).not.toMatch(/: $/)
      expect(message).toBe(`Google Analytics 4 API error 502: <title></title>${'z'.repeat(285)}`)
    })

    it('says "no response body" for an empty answer', async () => {
      answer(500, '')
      await expect(getClient().send(request)).rejects.toThrow(
        'Google Analytics 4 API error 500: no response body',
      )
    })

    it('treats a JSON body without an error object as raw text', async () => {
      answer(500, '{"error":"nope"}')
      const error = (await rejection(getClient().send(request))) as Ga4ApiError
      expect(error.body).toEqual({})
      expect(error.message).toBe('Google Analytics 4 API error 500: {"error":"nope"}')
    })

    it('reports the failure through trackBondFailure, without the message, before rethrowing', async () => {
      answer(500, '')
      await expect(getClient().send(request)).rejects.toBeInstanceOf(Ga4ApiError)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-ga4',
        operation: 'send',
        error: { name: 'Ga4Http500' },
      })
    })
  })

  describe('a network failure', () => {
    it('rethrows the original error and reports it as Ga4NetworkError', async () => {
      const failure = new TypeError('fetch failed')
      fetchMock.mockRejectedValue(failure)
      await expect(getClient().send(request)).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'analytics-ga4',
        operation: 'send',
        error: { name: 'Ga4NetworkError' },
      })
    })
  })

  describe("this bond's own failure reports", () => {
    const ownReport = event('bond_failure', { bond: 'analytics-ga4', operation: 'send' })

    it('are not reported again when the request carrying them fails (no report loop)', async () => {
      answer(503, '')
      await expect(
        getClient().send({ client_id: '1.2', events: [ownReport, ownReport] }),
      ).rejects.toBeInstanceOf(Ga4ApiError)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('do not hide the failure of a request that also carries other events', async () => {
      answer(503, '')
      await expect(
        getClient().send({ client_id: '1.2', events: [ownReport, event('order_placed')] }),
      ).rejects.toBeInstanceOf(Ga4ApiError)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it("do not cover another bond's failure reports", async () => {
      answer(503, '')
      const other = event('bond_failure', { bond: 'emails-mailgun', operation: 'send' })
      await expect(getClient().send({ client_id: '1.2', events: [other] })).rejects.toBeInstanceOf(
        Ga4ApiError,
      )
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })
  })
})

describe('getClient().validate', () => {
  it('POSTs to /debug/mp/collect with strict validation and resolves [] for a valid request', async () => {
    answer(200, JSON.stringify({ validationMessages: [] }))
    await expect(getClient().validate(request)).resolves.toEqual([])

    const { url, body } = sentAt()
    expect(`${url.origin}${url.pathname}`).toBe('https://www.google-analytics.com/debug/mp/collect')
    expect(url.searchParams.get('api_secret')).toBe(SECRET)
    expect(body).toEqual({ ...request, validation_behavior: 'ENFORCE_RECOMMENDATIONS' })
  })

  it('uses GA4_BASE_URL for the validation server too', async () => {
    vi.stubEnv('GA4_BASE_URL', 'https://region1.google-analytics.com/debug/mp/collect')
    answer(200, JSON.stringify({ validationMessages: [] }))
    await getClient().validate(request)
    const { url } = sentAt()
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://region1.google-analytics.com/debug/mp/collect',
    )
  })

  it("returns Google's findings, keeping only well-typed fields", async () => {
    answer(
      200,
      JSON.stringify({
        validationMessages: [
          {
            fieldPath: 'events',
            description: 'Event name error is reserved.',
            validationCode: 'NAME_RESERVED',
          },
          'junk',
          { fieldPath: 3, description: null },
        ],
      }),
    )
    await expect(getClient().validate(request)).resolves.toEqual([
      {
        fieldPath: 'events',
        description: 'Event name error is reserved.',
        validationCode: 'NAME_RESERVED',
      },
      { fieldPath: undefined, description: undefined, validationCode: undefined },
    ])
  })

  it.each([['{}'], ['not json'], [''], ['{"validationMessages":"none"}']])(
    'never reads the unreadable answer %j as "valid"',
    async (body) => {
      answer(200, body)
      const error = await rejection(getClient().validate(request))
      expect(error).toBeInstanceOf(Ga4ApiError)
      expect((error as Error).message).toContain('without a validationMessages list')
    },
  )

  it('reports a refused validation request with operation "validate"', async () => {
    answer(500, '')
    await expect(getClient().validate(request)).rejects.toBeInstanceOf(Ga4ApiError)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-ga4',
      operation: 'validate',
      error: { name: 'Ga4Http500' },
    })
  })

  it('applies the event limit before sending', async () => {
    const events = Array.from({ length: 26 }, (_, i) => event(`e${i}`))
    await expect(getClient().validate({ client_id: '1.2', events })).rejects.toThrow(RangeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Ga4ValidationError', () => {
  it('summarizes the first finding and keeps them all', () => {
    const messages = [
      {
        fieldPath: 'events',
        description: 'Event name error is reserved.',
        validationCode: 'NAME_RESERVED',
      },
      { fieldPath: 'events.params', description: 'Too long.', validationCode: 'VALUE_TOO_LONG' },
    ]
    const error = new Ga4ValidationError(messages)
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('Ga4ValidationError')
    expect(error.messages).toBe(messages)
    expect(error.message).toBe(
      'Google Analytics 4 validation failed with 2 finding(s): NAME_RESERVED at events: Event name error is reserved.',
    )
  })

  it('words a finding with no fields', () => {
    expect(new Ga4ValidationError([{}]).message).toBe(
      'Google Analytics 4 validation failed with 1 finding(s): UNKNOWN: no description',
    )
  })
})
