/**
 * Tests for the Polar REST transport and normalization.
 *
 * `fetch` is stubbed with real `Response` objects, so status, headers and body
 * parsing run through the same code a live Polar response does. No network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isConfigNotConfiguredError } from '@molecule/api-payments'

import {
  createCheckoutSession,
  createCustomerSession,
  getApiVersion,
  getBaseUrl,
  getCheckoutSession,
  getProduct,
  getQuantityField,
  getSubscription,
  getSubscriptionExpiresAt,
  getSubscriptionPeriodEnd,
  getSubscriptionPriceId,
  isPolarCheckout,
  isPolarOrder,
  isPolarSubscription,
  isSubscriptionActive,
  listCheckoutOrders,
  normalizeSubscription,
  normalizeSubscriptionStatus,
  POLAR_API_VERSION,
  POLAR_CHECKOUT_ID_PLACEHOLDER,
  POLAR_DEFAULT_BASE_URL,
  POLAR_PROVIDER_NAME,
  POLAR_REQUEST_TIMEOUT_MS,
  POLAR_SANDBOX_BASE_URL,
  PolarApiError,
  updateSubscription,
  willSubscriptionRenew,
} from '../provider.js'
import type { PolarSubscription } from '../types.js'

const { mockTrackBondFailure, mockLogger } = vi.hoisted(() => ({
  mockTrackBondFailure: vi.fn(),
  mockLogger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

const mockFetch = vi.fn()

const TOKEN = 'polar_oat_test_token'
const NOW = Date.parse('2026-12-17T12:00:00Z')
const FUTURE = '2027-01-17T12:00:00Z'
const PAST = '2026-11-17T12:00:00Z'

/** Builds a real JSON `Response`, echoing `Polar-Version` the way Polar does. */
const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = { 'polar-version': '2026-10' },
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

/** The `fetch` init every request must carry, apart from its body. */
const expectedInit = (
  method: string,
  options: { hasBody?: boolean; token?: string; version?: string } = {},
): Record<string, unknown> => ({
  method,
  redirect: 'error',
  signal: expect.any(AbortSignal),
  headers: {
    Authorization: `Bearer ${options.token ?? TOKEN}`,
    Accept: 'application/json',
    'Polar-Version': options.version ?? '2026-10',
    ...(options.hasBody ? { 'Content-Type': 'application/json' } : {}),
  },
  ...(options.hasBody ? { body: expect.any(String) } : {}),
})

/** The JSON body of the Nth `fetch` call. */
const sentBody = (call = 0): unknown => {
  const init = mockFetch.mock.calls[call]?.[1] as { body?: string } | undefined
  return JSON.parse(init?.body ?? 'null')
}

/** Builds a subscription fixture with sane, active defaults. */
const subscription = (overrides: Partial<PolarSubscription> = {}): PolarSubscription => ({
  id: 'sub-1',
  status: 'active',
  customer_id: 'cus-1',
  product_id: 'prod-1',
  current_period_start: '2026-12-01T00:00:00Z',
  current_period_end: FUTURE,
  cancel_at_period_end: false,
  canceled_at: null,
  ends_at: null,
  ended_at: null,
  checkout_id: 'chk-1',
  seats: null,
  units: null,
  customer: { id: 'cus-1', external_id: 'user-1', email: 'buyer@example.com' },
  prices: [{ id: 'price-1', amount_type: 'fixed' }],
  metadata: { userId: 'user-1' },
  ...overrides,
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('POLAR_ACCESS_TOKEN', TOKEN)
  // Empty counts as unset — isolates the suite from the machine's environment.
  vi.stubEnv('POLAR_ENVIRONMENT', '')
  vi.stubEnv('POLAR_BASE_URL', '')
  vi.stubEnv('POLAR_API_VERSION', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('constants', () => {
  it('exports Polar’s base URLs, API version, provider name and placeholder', () => {
    expect(POLAR_DEFAULT_BASE_URL).toBe('https://api.polar.sh/v1')
    expect(POLAR_SANDBOX_BASE_URL).toBe('https://sandbox-api.polar.sh/v1')
    expect(POLAR_API_VERSION).toBe('2026-10')
    expect(POLAR_PROVIDER_NAME).toBe('polar')
    expect(POLAR_CHECKOUT_ID_PLACEHOLDER).toBe('{CHECKOUT_ID}')
    expect(POLAR_REQUEST_TIMEOUT_MS).toBe(8000)
  })
})

describe('getBaseUrl', () => {
  it('defaults to production', () => {
    expect(getBaseUrl()).toBe('https://api.polar.sh/v1')
  })

  it('uses production when POLAR_ENVIRONMENT says so', () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'production')
    expect(getBaseUrl()).toBe('https://api.polar.sh/v1')
  })

  it('uses the sandbox when POLAR_ENVIRONMENT=sandbox', () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'sandbox')
    expect(getBaseUrl()).toBe('https://sandbox-api.polar.sh/v1')
  })

  it('ignores case and surrounding whitespace in POLAR_ENVIRONMENT', () => {
    vi.stubEnv('POLAR_ENVIRONMENT', '  Sandbox ')
    expect(getBaseUrl()).toBe('https://sandbox-api.polar.sh/v1')
  })

  it('throws a tagged config error for an unknown POLAR_ENVIRONMENT, without echoing the value', () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'staging-s3cret')

    let thrown: unknown
    try {
      getBaseUrl()
    } catch (error) {
      thrown = error
    }

    expect(isConfigNotConfiguredError(thrown)).toBe(true)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toContain(
      'POLAR_ENVIRONMENT must be "production" or "sandbox"',
    )
    expect((thrown as Error).message).not.toContain('staging-s3cret')
  })

  it('lets POLAR_BASE_URL override the environment', () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'sandbox')
    vi.stubEnv('POLAR_BASE_URL', 'https://broker.example.com/v1')
    expect(getBaseUrl()).toBe('https://broker.example.com/v1')
  })

  it('strips trailing slashes from the override so paths do not double up', () => {
    vi.stubEnv('POLAR_BASE_URL', ' https://broker.example.com/v1// ')
    expect(getBaseUrl()).toBe('https://broker.example.com/v1')
  })
})

describe('getApiVersion', () => {
  it('defaults to the version this bond was written against', () => {
    expect(getApiVersion()).toBe('2026-10')
  })

  it('honours POLAR_API_VERSION', () => {
    vi.stubEnv('POLAR_API_VERSION', ' 2027-01 ')
    expect(getApiVersion()).toBe('2027-01')
  })

  it('falls back to the default for a blank POLAR_API_VERSION', () => {
    vi.stubEnv('POLAR_API_VERSION', '   ')
    expect(getApiVersion()).toBe('2026-10')
  })
})

describe('PolarApiError', () => {
  it('carries status, code and body, and is NOT tagged for the API middleware', () => {
    const error = new PolarApiError(
      'Polar API error 401 (Unauthorized): Unauthorized',
      401,
      'Unauthorized',
      {
        error: 'Unauthorized',
        detail: 'Unauthorized',
      },
    )

    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(PolarApiError)
    expect(error.name).toBe('PolarApiError')
    expect(error.status).toBe(401)
    expect(error.code).toBe('Unauthorized')
    expect(error.body).toEqual({ error: 'Unauthorized', detail: 'Unauthorized' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(isConfigNotConfiguredError(error)).toBe(false)
  })

  it('leaves code and body undefined when not given', () => {
    const error = new PolarApiError('Polar API error 502: bad gateway', 502)

    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
  })
})

describe('createCheckoutSession', () => {
  const checkout = { id: 'chk-1', status: 'open', url: 'https://polar.sh/checkout/chk-1' }

  it('POSTs every option to /checkouts/ with the bearer token and pinned version', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    const result = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/plan-updated?provider=polar&sessionId={CHECKOUT_ID}',
      returnUrl: 'https://app.example.com/pricing',
      externalCustomerId: 'user-1',
      metadata: { userId: 'user-1' },
      seats: 5,
    })

    expect(result).toEqual(checkout)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/checkouts/',
      expectedInit('POST', { hasBody: true }),
    )
    expect(sentBody()).toEqual({
      products: ['prod-1'],
      success_url: 'https://app.example.com/plan-updated?provider=polar&sessionId={CHECKOUT_ID}',
      return_url: 'https://app.example.com/pricing',
      external_customer_id: 'user-1',
      metadata: { userId: 'user-1' },
      seats: 5,
    })
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('sends only the product and success URL when nothing else is given', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(sentBody()).toEqual({
      products: ['prod-1'],
      success_url: 'https://app.example.com/ok',
    })
  })

  it('sends units for a unit-based purchase', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
      units: 40,
    })

    expect(sentBody()).toEqual({
      products: ['prod-1'],
      success_url: 'https://app.example.com/ok',
      units: 40,
    })
  })

  it('aborts a request after POLAR_REQUEST_TIMEOUT_MS', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(timeout).toHaveBeenCalledWith(8000)
    timeout.mockRestore()
  })

  it('calls the sandbox when POLAR_ENVIRONMENT=sandbox', async () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'sandbox')
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(mockFetch).toHaveBeenCalledWith(
      'https://sandbox-api.polar.sh/v1/checkouts/',
      expect.any(Object),
    )
  })

  it('calls POLAR_BASE_URL when it is set', async () => {
    vi.stubEnv('POLAR_BASE_URL', 'https://broker.example.com/v1/')
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(mockFetch).toHaveBeenCalledWith(
      'https://broker.example.com/v1/checkouts/',
      expect.any(Object),
    )
  })

  it('pins the version from POLAR_API_VERSION when it is set', async () => {
    vi.stubEnv('POLAR_API_VERSION', '2027-01')
    mockFetch.mockResolvedValue(jsonResponse(201, checkout, { 'polar-version': '2027-01' }))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/checkouts/',
      expectedInit('POST', { hasBody: true, version: '2027-01' }),
    )
  })

  it('reads the access token on every call, never at import time', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })
    vi.stubEnv('POLAR_ACCESS_TOKEN', 'polar_oat_rotated')
    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      'https://api.polar.sh/v1/checkouts/',
      expectedInit('POST', { hasBody: true }),
    )
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      'https://api.polar.sh/v1/checkouts/',
      expectedInit('POST', { hasBody: true, token: 'polar_oat_rotated' }),
    )
  })

  it('trims whitespace around the access token', async () => {
    vi.stubEnv('POLAR_ACCESS_TOKEN', `  ${TOKEN}\n`)
    mockFetch.mockResolvedValue(jsonResponse(201, checkout))

    await createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' })

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/checkouts/',
      expectedInit('POST', { hasBody: true }),
    )
  })

  it('throws a tagged config error BEFORE any network call when the token is unset', async () => {
    vi.stubEnv('POLAR_ACCESS_TOKEN', '')

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(isConfigNotConfiguredError(failure)).toBe(true)
    expect(failure).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((failure as Error).message).toContain('POLAR_ACCESS_TOKEN is not set')
    expect(mockFetch).not.toHaveBeenCalled()
    // Not a vendor failure — nothing was sent to Polar.
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('treats a whitespace-only token as unset', async () => {
    vi.stubEnv('POLAR_ACCESS_TOKEN', '   ')

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(isConfigNotConfiguredError(failure)).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws the tagged config error for an invalid POLAR_ENVIRONMENT before any network call', async () => {
    vi.stubEnv('POLAR_ENVIRONMENT', 'test')

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(isConfigNotConfiguredError(failure)).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('throws PolarApiError and tracks the failure on a 401', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(401, { error: 'Unauthorized', detail: 'Unauthorized' }),
    )

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({
      name: 'PolarApiError',
      status: 401,
      code: 'Unauthorized',
      body: { error: 'Unauthorized', detail: 'Unauthorized' },
      message: 'Polar API error 401 (Unauthorized): Unauthorized',
    })
    // Polar's 401 is about OUR token, not the caller's request: never tagged.
    expect(failure).not.toHaveProperty('statusCode')
    expect(failure).not.toHaveProperty('errorKey')
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarHttp401' },
      detail: 'Unauthorized',
    })
    expect(mockLogger.error).toHaveBeenCalledWith('Polar createCheckoutSession failed:', failure)
  })

  it('renders 422 validation issues as field: message and drops the echoed input', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        detail: [
          {
            loc: ['body', 'products', 0],
            msg: 'Input should be a valid UUID',
            type: 'uuid_parsing',
            input: 'what-the-caller-sent',
            ctx: { error: 'invalid character' },
          },
          { loc: ['body', 'success_url'], msg: 'Input should be a valid URL', type: 'url_parsing' },
        ],
      }),
    )

    const failure = await createCheckoutSession({
      productId: 'not-a-uuid',
      successUrl: 'nope',
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({
      status: 422,
      code: undefined,
      message:
        'Polar API error 422: body.products.0: Input should be a valid UUID; body.success_url: Input should be a valid URL',
    })
    expect((failure as PolarApiError).body).toEqual({
      error: undefined,
      detail: [
        { loc: ['body', 'products', 0], msg: 'Input should be a valid UUID', type: 'uuid_parsing' },
        { loc: ['body', 'success_url'], msg: 'Input should be a valid URL', type: 'url_parsing' },
      ],
    })
    expect(JSON.stringify((failure as PolarApiError).body)).not.toContain('what-the-caller-sent')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarHttp422' },
    })
  })

  it('reports a non-JSON 5xx body by its text', async () => {
    mockFetch.mockResolvedValue(
      new Response('<html>Bad Gateway</html>', {
        status: 502,
        headers: { 'polar-version': '2026-10' },
      }),
    )

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({
      status: 502,
      code: undefined,
      body: undefined,
      message: 'Polar API error 502: <html>Bad Gateway</html>',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarHttp502' },
    })
  })

  it('reports an empty error body as such', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 500, headers: { 'polar-version': '2026-10' } }),
    )

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 500, message: 'Polar API error 500: no response body' })
  })

  it('rethrows a network failure unchanged and tracks it', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(networkError)

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBe(networkError)
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarNetworkError' },
    })
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Polar createCheckoutSession failed:',
      networkError,
    )
  })

  it('tracks a timed-out request as its own class', async () => {
    const timedOut = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    mockFetch.mockRejectedValue(timedOut)

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBe(timedOut)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarTimeout' },
    })
  })

  it('reports a 404 that does not echo Polar-Version as a retired API version', async () => {
    // Exactly what the live API answers to an unknown version: no header.
    mockFetch.mockResolvedValue(jsonResponse(404, { detail: 'Not Found' }, {}))

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({ status: 404, code: 'ApiVersionNotServed' })
    expect((failure as Error).message).toContain('did not serve API version "2026-10"')
    expect((failure as Error).message).toContain('POLAR_API_VERSION')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarApiVersionNotServed' },
      detail: 'ApiVersionNotServed',
    })
  })

  it('rejects a 2xx body it cannot read, and tracks it', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { unexpected: true }))

    const failure = await createCheckoutSession({
      productId: 'prod-1',
      successUrl: 'https://app.example.com/ok',
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({
      status: 201,
      code: 'UnexpectedResponse',
      message: 'Polar createCheckoutSession answered 201 with a body this bond cannot read.',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCheckoutSession',
      error: { name: 'PolarUnexpectedResponse' },
      detail: 'UnexpectedResponse',
    })
  })

  it('rejects an empty 2xx body', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 201, headers: { 'polar-version': '2026-10' } }),
    )

    await expect(
      createCheckoutSession({ productId: 'prod-1', successUrl: 'https://app.example.com/ok' }),
    ).rejects.toMatchObject({ code: 'UnexpectedResponse' })
  })
})

describe('getCheckoutSession', () => {
  const checkout = { id: 'chk-1', status: 'succeeded', subscription_id: 'sub-1' }

  it('GETs /checkouts/{id} with no body and no Content-Type', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, checkout))

    const result = await getCheckoutSession('chk-1')

    expect(result).toEqual(checkout)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/checkouts/chk-1',
      expectedInit('GET'),
    )
    expect(mockFetch.mock.calls[0]?.[1]).not.toHaveProperty('body')
  })

  it('URL-encodes an id containing path-significant characters', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, checkout))

    await getCheckoutSession('../subscriptions/x?y=1')

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/checkouts/..%2Fsubscriptions%2Fx%3Fy%3D1',
      expect.any(Object),
    )
  })

  it('returns null without calling Polar for an empty id', async () => {
    expect(await getCheckoutSession('')).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null — and tracks nothing — when Polar has no such checkout', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { error: 'ResourceNotFound', detail: 'Not found' }),
    )

    expect(await getCheckoutSession('chk-missing')).toBeNull()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
    expect(mockLogger.error).not.toHaveBeenCalled()
  })

  it('returns null — and tracks nothing — when Polar rejects the id’s format', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        detail: [
          { loc: ['path', 'id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' },
        ],
      }),
    )

    expect(await getCheckoutSession('not-a-uuid')).toBeNull()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('throws on a bare 404 (a wrong path), which is not "no such checkout"', async () => {
    mockFetch.mockResolvedValue(jsonResponse(404, { detail: 'Not Found' }))

    const failure = await getCheckoutSession('chk-1').catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(PolarApiError)
    expect(failure).toMatchObject({ status: 404, code: undefined })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'getCheckoutSession',
      error: { name: 'PolarHttp404' },
    })
  })

  it('throws on a retired API version rather than reporting "no such checkout"', async () => {
    mockFetch.mockResolvedValue(jsonResponse(404, { detail: 'Not Found' }, {}))

    await expect(getCheckoutSession('chk-1')).rejects.toMatchObject({
      code: 'ApiVersionNotServed',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
  })

  it('throws and tracks on a 5xx', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(503, { error: 'ServiceUnavailable', detail: 'Try again later' }),
    )

    await expect(getCheckoutSession('chk-1')).rejects.toMatchObject({
      status: 503,
      code: 'ServiceUnavailable',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'getCheckoutSession',
      error: { name: 'PolarHttp503' },
      detail: 'ServiceUnavailable',
    })
  })

  it('throws and tracks on a network failure', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    await expect(getCheckoutSession('chk-1')).rejects.toThrow('fetch failed')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'getCheckoutSession',
      error: { name: 'PolarNetworkError' },
    })
  })

  it('throws a tagged config error before any network call when the token is unset', async () => {
    vi.stubEnv('POLAR_ACCESS_TOKEN', '')

    const failure = await getCheckoutSession('chk-1').catch((error: unknown) => error)

    expect(isConfigNotConfiguredError(failure)).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getSubscription', () => {
  it('GETs /subscriptions/{id}', async () => {
    const body = subscription()
    mockFetch.mockResolvedValue(jsonResponse(200, body))

    expect(await getSubscription('sub-1')).toEqual(body)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/subscriptions/sub-1',
      expectedInit('GET'),
    )
  })

  it('returns null for an empty id without calling Polar', async () => {
    expect(await getSubscription('')).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns null when Polar has no such subscription', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { error: 'ResourceNotFound', detail: 'Not found' }),
    )

    expect(await getSubscription('sub-missing')).toBeNull()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('rejects a 200 body missing the fields it reads', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { id: 'sub-1', status: 'active' }))

    await expect(getSubscription('sub-1')).rejects.toMatchObject({ code: 'UnexpectedResponse' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'getSubscription',
      error: { name: 'PolarUnexpectedResponse' },
      detail: 'UnexpectedResponse',
    })
  })
})

describe('updateSubscription', () => {
  it('PATCHes a plan change with its proration behaviour', async () => {
    const body = subscription({ product_id: 'prod-2' })
    mockFetch.mockResolvedValue(jsonResponse(200, body))

    const result = await updateSubscription('sub-1', {
      product_id: 'prod-2',
      proration_behavior: 'invoice',
    })

    expect(result).toEqual(body)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/subscriptions/sub-1',
      expectedInit('PATCH', { hasBody: true }),
    )
    expect(sentBody()).toEqual({ product_id: 'prod-2', proration_behavior: 'invoice' })
  })

  it('PATCHes a seat change, a unit change, a cancellation, an un-cancellation and a revocation', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, subscription()))

    await updateSubscription('sub-1', { seats: 25, proration_behavior: 'invoice' })
    await updateSubscription('sub-1', { units: 40 })
    await updateSubscription('sub-1', { cancel_at_period_end: true })
    await updateSubscription('sub-1', { cancel_at_period_end: false })
    await updateSubscription('sub-1', { revoke: true })

    expect(sentBody(0)).toEqual({ seats: 25, proration_behavior: 'invoice' })
    expect(sentBody(1)).toEqual({ units: 40 })
    expect(sentBody(2)).toEqual({ cancel_at_period_end: true })
    expect(sentBody(3)).toEqual({ cancel_at_period_end: false })
    expect(sentBody(4)).toEqual({ revoke: true })
  })

  it('throws and tracks a 402 when the charge for the change fails', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(402, { error: 'PaymentFailed', detail: 'The charge failed.' }),
    )

    await expect(
      updateSubscription('sub-1', { product_id: 'prod-2', proration_behavior: 'invoice' }),
    ).rejects.toMatchObject({ status: 402, code: 'PaymentFailed' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'updateSubscription',
      error: { name: 'PolarHttp402' },
      detail: 'PaymentFailed',
    })
  })

  it('throws on ResourceNotFound — a missing subscription is a failure for a write', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { error: 'ResourceNotFound', detail: 'Not found' }),
    )

    await expect(
      updateSubscription('sub-missing', { cancel_at_period_end: true }),
    ).rejects.toMatchObject({ status: 404, code: 'ResourceNotFound' })
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
  })
})

describe('getProduct', () => {
  it('GETs /products/{id}', async () => {
    const product = { id: 'prod-1', is_recurring: true, prices: [{ id: 'price-1' }] }
    mockFetch.mockResolvedValue(jsonResponse(200, product))

    expect(await getProduct('prod-1')).toEqual(product)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/products/prod-1',
      expectedInit('GET'),
    )
  })

  it('returns null when Polar has no such product, or for an empty id', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { error: 'ResourceNotFound', detail: 'Not found' }),
    )

    expect(await getProduct('prod-missing')).toBeNull()
    expect(await getProduct('')).toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })
})

describe('listCheckoutOrders', () => {
  it('GETs /orders/ filtered by checkout id and returns the orders', async () => {
    const order = { id: 'ord-1', status: 'paid', customer_id: 'cus-1', product_id: 'prod-1' }
    mockFetch.mockResolvedValue(jsonResponse(200, { items: [order], pagination: {} }))

    expect(await listCheckoutOrders('chk 1&x')).toEqual([order])
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/orders/?checkout_id=chk%201%26x',
      expectedInit('GET'),
    )
  })

  it('drops items that are not orders and returns an empty array for none', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { items: [{ id: 'ord-1' }, null, 'x'], pagination: {} }),
    )
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { items: [], pagination: {} }))

    expect(await listCheckoutOrders('chk-1')).toEqual([])
    expect(await listCheckoutOrders('chk-1')).toEqual([])
  })

  it('rejects a 200 body that is not a list', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { id: 'ord-1' }))

    await expect(listCheckoutOrders('chk-1')).rejects.toMatchObject({
      code: 'UnexpectedResponse',
    })
  })

  it('throws and tracks on a 403 (a token without orders:read)', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(403, { error: 'insufficient_scope', detail: 'Missing scope orders:read' }),
    )

    await expect(listCheckoutOrders('chk-1')).rejects.toMatchObject({
      status: 403,
      code: 'insufficient_scope',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'listCheckoutOrders',
      error: { name: 'PolarHttp403' },
      detail: 'insufficient_scope',
    })
  })
})

describe('createCustomerSession', () => {
  const session = {
    id: 'ses-1',
    customer_portal_url: 'https://polar.sh/acme/portal?customer_session_token=tok',
  }

  it('POSTs the Polar customer id and return URL to /customer-sessions/', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, session))

    const result = await createCustomerSession({
      customerId: 'cus-1',
      returnUrl: 'https://app.example.com/billing',
    })

    expect(result).toEqual(session)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.polar.sh/v1/customer-sessions/',
      expectedInit('POST', { hasBody: true }),
    )
    expect(sentBody()).toEqual({
      customer_id: 'cus-1',
      return_url: 'https://app.example.com/billing',
    })
  })

  it('identifies the customer by external id when no Polar id is given', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, session))

    await createCustomerSession({ externalCustomerId: 'user-1' })

    expect(sentBody()).toEqual({ external_customer_id: 'user-1' })
  })

  it('prefers the Polar customer id when both are given', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, session))

    await createCustomerSession({ customerId: 'cus-1', externalCustomerId: 'user-1' })

    expect(sentBody()).toEqual({ customer_id: 'cus-1' })
  })

  it('throws a TypeError without calling Polar when no customer is named', async () => {
    await expect(createCustomerSession({})).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('rejects a 201 body without a portal URL', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { id: 'ses-1' }))

    await expect(createCustomerSession({ customerId: 'cus-1' })).rejects.toMatchObject({
      code: 'UnexpectedResponse',
    })
  })

  it('throws and tracks a 409', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(409, { error: 'Conflict', detail: 'Several customers match.' }),
    )

    await expect(createCustomerSession({ externalCustomerId: 'user-1' })).rejects.toMatchObject({
      status: 409,
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'payments-polar',
      operation: 'createCustomerSession',
      error: { name: 'PolarHttp409' },
      detail: 'Conflict',
    })
  })
})

describe('type guards', () => {
  it('isPolarSubscription needs id, status, customer_id and product_id', () => {
    expect(isPolarSubscription(subscription())).toBe(true)
    expect(isPolarSubscription({ id: 'sub-1', status: 'active', customer_id: 'cus-1' })).toBe(false)
    expect(isPolarSubscription({ ...subscription(), id: 1 })).toBe(false)
    expect(isPolarSubscription(null)).toBe(false)
    expect(isPolarSubscription([subscription()])).toBe(false)
    expect(isPolarSubscription('sub-1')).toBe(false)
  })

  it('isPolarCheckout needs id and status', () => {
    expect(isPolarCheckout({ id: 'chk-1', status: 'open' })).toBe(true)
    expect(isPolarCheckout({ id: 'chk-1' })).toBe(false)
    expect(isPolarCheckout(undefined)).toBe(false)
  })

  it('isPolarOrder needs id, status and customer_id', () => {
    expect(isPolarOrder({ id: 'ord-1', status: 'paid', customer_id: 'cus-1' })).toBe(true)
    expect(isPolarOrder({ id: 'ord-1', status: 'paid' })).toBe(false)
    expect(isPolarOrder(42)).toBe(false)
  })
})

describe('normalizeSubscriptionStatus', () => {
  it('maps every Polar status onto the core vocabulary', () => {
    expect(normalizeSubscriptionStatus('active')).toBe('active')
    expect(normalizeSubscriptionStatus('trialing')).toBe('trialing')
    expect(normalizeSubscriptionStatus('past_due')).toBe('past_due')
    expect(normalizeSubscriptionStatus('paused')).toBe('paused')
    expect(normalizeSubscriptionStatus('incomplete')).toBe('pending')
    expect(normalizeSubscriptionStatus('canceled')).toBe('canceled')
    expect(normalizeSubscriptionStatus('unpaid')).toBe('canceled')
    expect(normalizeSubscriptionStatus('incomplete_expired')).toBe('expired')
    expect(normalizeSubscriptionStatus('trial_ended')).toBe('expired')
  })

  it('maps anything else to unknown', () => {
    expect(normalizeSubscriptionStatus('something_new')).toBe('unknown')
    expect(normalizeSubscriptionStatus('')).toBe('unknown')
    expect(normalizeSubscriptionStatus(undefined)).toBe('unknown')
  })
})

describe('getSubscriptionPeriodEnd / getSubscriptionExpiresAt', () => {
  it('reads current_period_end', () => {
    expect(getSubscriptionPeriodEnd(subscription())).toBe(Date.parse(FUTURE))
    expect(getSubscriptionExpiresAt(subscription())).toBe('2027-01-17T12:00:00.000Z')
  })

  it('falls back to ends_at when there is no period end', () => {
    const sub = subscription({ current_period_end: null, ends_at: FUTURE })

    expect(getSubscriptionPeriodEnd(sub)).toBe(Date.parse(FUTURE))
  })

  it('is undefined when neither is present or parseable', () => {
    expect(getSubscriptionPeriodEnd(subscription({ current_period_end: null }))).toBeUndefined()
    expect(
      getSubscriptionPeriodEnd(subscription({ current_period_end: 'not a date' })),
    ).toBeUndefined()
    expect(
      getSubscriptionExpiresAt(subscription({ current_period_end: undefined })),
    ).toBeUndefined()
  })
})

describe('isSubscriptionActive', () => {
  it('is true for an active or trialing subscription with its period end ahead', () => {
    expect(isSubscriptionActive(subscription(), NOW)).toBe(true)
    expect(isSubscriptionActive(subscription({ status: 'trialing' }), NOW)).toBe(true)
  })

  it('stays true for a subscription canceled at period end — it is paid until then', () => {
    expect(
      isSubscriptionActive(
        subscription({ cancel_at_period_end: true, canceled_at: PAST, ends_at: FUTURE }),
        NOW,
      ),
    ).toBe(true)
  })

  it('is false for every status that does not confer access', () => {
    for (const status of [
      'past_due',
      'paused',
      'trial_ended',
      'incomplete',
      'incomplete_expired',
      'canceled',
      'unpaid',
      'something_new',
    ]) {
      expect(isSubscriptionActive(subscription({ status }), NOW)).toBe(false)
    }
  })

  it('is false once the period end has passed', () => {
    expect(isSubscriptionActive(subscription({ current_period_end: PAST }), NOW)).toBe(false)
    expect(
      isSubscriptionActive(subscription({ current_period_end: new Date(NOW).toISOString() }), NOW),
    ).toBe(false)
  })

  it('is false when the subscription carries no period end at all (never grant without an expiry)', () => {
    expect(isSubscriptionActive(subscription({ current_period_end: null }), NOW)).toBe(false)
  })

  it('is false once ended_at is set, whatever the status says', () => {
    expect(isSubscriptionActive(subscription({ ended_at: PAST }), NOW)).toBe(false)
  })

  it('is false for null', () => {
    expect(isSubscriptionActive(null)).toBe(false)
  })

  it('defaults `now` to the current time', () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
    const yesterday = new Date(Date.now() - 86_400_000).toISOString()

    expect(isSubscriptionActive(subscription({ current_period_end: tomorrow }))).toBe(true)
    expect(isSubscriptionActive(subscription({ current_period_end: yesterday }))).toBe(false)
  })
})

describe('willSubscriptionRenew', () => {
  it('is true for a running subscription', () => {
    expect(willSubscriptionRenew(subscription())).toBe(true)
    expect(willSubscriptionRenew(subscription({ status: 'trialing' }))).toBe(true)
  })

  it('is false when it is scheduled to end', () => {
    expect(willSubscriptionRenew(subscription({ cancel_at_period_end: true }))).toBe(false)
    expect(willSubscriptionRenew(subscription({ ends_at: FUTURE }))).toBe(false)
  })

  it('is false when it has ended or is not in a renewing status', () => {
    expect(willSubscriptionRenew(subscription({ ended_at: PAST }))).toBe(false)
    expect(willSubscriptionRenew(subscription({ status: 'canceled' }))).toBe(false)
    expect(willSubscriptionRenew(subscription({ status: 'past_due' }))).toBe(false)
    expect(willSubscriptionRenew(subscription({ status: 'paused' }))).toBe(false)
  })
})

describe('getSubscriptionPriceId', () => {
  it('returns the first price id', () => {
    expect(getSubscriptionPriceId(subscription())).toBe('price-1')
  })

  it('is undefined when the subscription lists no price', () => {
    expect(getSubscriptionPriceId(subscription({ prices: [] }))).toBeUndefined()
    expect(getSubscriptionPriceId(subscription({ prices: undefined }))).toBeUndefined()
  })
})

describe('getQuantityField', () => {
  it('is seats for a seat-based price', () => {
    expect(
      getQuantityField({
        id: 'prod-1',
        prices: [
          { id: 'p1', amount_type: 'fixed' },
          { id: 'p2', amount_type: 'seat_based' },
        ],
      }),
    ).toBe('seats')
  })

  it('is units for a unit-based price', () => {
    expect(
      getQuantityField({ id: 'prod-1', prices: [{ id: 'p1', amount_type: 'unit_based' }] }),
    ).toBe('units')
  })

  it('is null for a product that is sold once', () => {
    expect(
      getQuantityField({ id: 'prod-1', prices: [{ id: 'p1', amount_type: 'fixed' }] }),
    ).toBeNull()
    expect(
      getQuantityField({ id: 'prod-1', prices: [{ id: 'p1', amount_type: 'metered_unit' }] }),
    ).toBeNull()
    expect(getQuantityField({ id: 'prod-1', prices: [] })).toBeNull()
    expect(getQuantityField({ id: 'prod-1' })).toBeNull()
  })
})

describe('normalizeSubscription', () => {
  it('normalizes an active subscription', () => {
    const sub = subscription()

    expect(normalizeSubscription(sub, NOW)).toEqual({
      provider: 'polar',
      subscriptionId: 'sub-1',
      productId: 'prod-1',
      status: 'active',
      isActive: true,
      currentPeriodStart: Date.parse('2026-12-01T00:00:00Z'),
      currentPeriodEnd: Date.parse(FUTURE),
      willRenew: true,
      canceledAt: undefined,
      rawData: sub,
    })
  })

  it('reports a subscription canceled at period end as active but not renewing', () => {
    const normalized = normalizeSubscription(
      subscription({ cancel_at_period_end: true, canceled_at: PAST, ends_at: FUTURE }),
      NOW,
    )

    expect(normalized).toMatchObject({
      status: 'active',
      isActive: true,
      willRenew: false,
      canceledAt: Date.parse(PAST),
    })
  })

  it('reports a revoked subscription as canceled and inactive', () => {
    const normalized = normalizeSubscription(
      subscription({ status: 'canceled', ended_at: PAST }),
      NOW,
    )

    expect(normalized).toMatchObject({
      status: 'canceled',
      isActive: false,
      willRenew: false,
      canceledAt: Date.parse(PAST),
    })
  })

  it('reports past_due as inactive', () => {
    expect(normalizeSubscription(subscription({ status: 'past_due' }), NOW)).toMatchObject({
      status: 'past_due',
      isActive: false,
      willRenew: false,
    })
  })
})
