/**
 * Tests for the TaxJar sales tax provider and its HTTP client.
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
import { getSecretDefinition } from '@molecule/api-secrets'
import { BOND_TYPE, calculateTax, getTaxRate, setProvider } from '@molecule/api-tax'

import {
  createProvider,
  fetchTaxJarRate,
  provider,
  TAXJAR_DEFAULT_BASE_URL,
  TAXJAR_SANDBOX_BASE_URL,
  TAXJAR_TIMEOUT_MS,
  TaxJarApiError,
  taxTaxjarSecretDefinitions,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const API_KEY = 'test-taxjar-key'

/** TaxJar's `POST /taxes` answer for the order in `ORDER`. */
const TAX_BODY = {
  tax: {
    order_total_amount: 16.5,
    shipping: 1.5,
    taxable_amount: 15,
    amount_to_collect: 1.35,
    rate: 0.09,
    has_nexus: true,
    freight_taxable: false,
    tax_source: 'destination',
    breakdown: {
      state_tax_collectable: 0.98,
      county_tax_collectable: 0.15,
      city_tax_collectable: 0,
      special_district_tax_collectable: 0.22,
    },
  },
}

/** What the provider resolves for `TAX_BODY`. */
const TAX_RESULT = {
  orderTotalAmount: 16.5,
  taxableAmount: 15,
  amountToCollect: 1.35,
  rate: 0.09,
  hasNexus: true,
  freightTaxable: false,
  taxSource: 'destination',
  breakdown: {
    stateTaxCollectable: 0.98,
    countyTaxCollectable: 0.15,
    cityTaxCollectable: 0,
    specialTaxCollectable: 0.22,
  },
}

/** TaxJar's `GET /rates/90404` answer. */
const RATE_BODY = {
  rate: {
    zip: '90404',
    country: 'US',
    state: 'CA',
    state_rate: '0.0625',
    county_rate: '0.01',
    city_rate: '0.0',
    combined_rate: '0.1025',
    freight_taxable: false,
  },
}

/** A core order to calculate. */
const ORDER = {
  from: { country: 'US', state: 'CA', zip: '92093', city: 'La Jolla' },
  to: { country: 'US', state: 'CA', zip: '90002', city: 'Los Angeles' },
  shipping: 1.5,
  lineItems: [{ id: '1', quantity: 1, unitPrice: 15, productTaxCode: '20010' }],
}

/**
 * Builds a JSON `Response` the way TaxJar answers.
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
 * Runs a promise expected to reject with a `TaxJarApiError` and returns the error.
 * @param promise - The call under test.
 * @returns The error it rejected with.
 */
const rejection = async (promise: Promise<unknown>): Promise<TaxJarApiError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(TaxJarApiError)
  if (!(error instanceof TaxJarApiError)) throw new Error('expected a TaxJarApiError')
  return error
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('TAXJAR_API_KEY', API_KEY)
  vi.stubEnv('TAXJAR_SANDBOX', '')
  vi.stubEnv('TAXJAR_BASE_URL', '')
  unbond(BOND_TYPE)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('secrets', () => {
  it('registers TAXJAR_API_KEY (required), TAXJAR_SANDBOX and TAXJAR_BASE_URL (optional)', () => {
    expect(getSecretDefinition('TAXJAR_API_KEY')).toMatchObject({ required: true })
    expect(getSecretDefinition('TAXJAR_SANDBOX')).toMatchObject({ required: false })
    expect(getSecretDefinition('TAXJAR_BASE_URL')).toMatchObject({ required: false })
    expect(taxTaxjarSecretDefinitions.map((definition) => definition.key)).toEqual([
      'TAXJAR_API_KEY',
      'TAXJAR_SANDBOX',
      'TAXJAR_BASE_URL',
    ])
  })
})

describe('configuration', () => {
  it.each(['', '   '])(
    'rejects both calls with a tagged config error while TAXJAR_API_KEY is %j',
    async (value) => {
      vi.stubEnv('TAXJAR_API_KEY', value)

      for (const call of [
        provider.calculateTax(ORDER),
        provider.getRate({ zip: '90404', country: 'US' }),
      ]) {
        await expect(call).rejects.toMatchObject({
          statusCode: 503,
          errorKey: 'config.notConfigured',
          message: expect.stringContaining('TAXJAR_API_KEY is not set'),
        })
      }
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('sends the trimmed key as a Bearer token to production by default', async () => {
    vi.stubEnv('TAXJAR_API_KEY', `  ${API_KEY}\n`)
    mockFetch.mockResolvedValue(jsonResponse(200, TAX_BODY))

    await provider.calculateTax(ORDER)

    const { url, headers } = fetchCall()
    expect(url).toBe(`${TAXJAR_DEFAULT_BASE_URL}/taxes`)
    expect(headers.get('Authorization')).toBe(`Bearer ${API_KEY}`)
  })

  it.each(['true', 'TRUE', '1', 'yes', ' on '])(
    'uses the sandbox when TAXJAR_SANDBOX is %j',
    async (value) => {
      vi.stubEnv('TAXJAR_SANDBOX', value)
      mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

      await provider.getRate({ zip: '90404', country: 'US' })

      expect(fetchCall().url).toBe(`${TAXJAR_SANDBOX_BASE_URL}/rates/90404?country=US`)
    },
  )

  it.each(['false', '0', 'no', 'OFF'])(
    'uses production when TAXJAR_SANDBOX is %j',
    async (value) => {
      vi.stubEnv('TAXJAR_SANDBOX', value)
      mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

      await provider.getRate({ zip: '90404', country: 'US' })

      expect(fetchCall().url.startsWith(`${TAXJAR_DEFAULT_BASE_URL}/rates/`)).toBe(true)
    },
  )

  it('refuses an unrecognizable TAXJAR_SANDBOX instead of silently using production', async () => {
    vi.stubEnv('TAXJAR_SANDBOX', 'ture')

    await expect(provider.calculateTax(ORDER)).rejects.toThrow(
      /TAXJAR_SANDBOX must be true or false .* got "ture"/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('uses TAXJAR_BASE_URL without its trailing slash, over TAXJAR_SANDBOX', async () => {
    vi.stubEnv('TAXJAR_BASE_URL', 'http://localhost:4010/v2//')
    vi.stubEnv('TAXJAR_SANDBOX', 'not-a-boolean')
    mockFetch.mockResolvedValue(jsonResponse(200, TAX_BODY))

    await provider.calculateTax(ORDER)

    expect(fetchCall().url).toBe('http://localhost:4010/v2/taxes')
  })

  it.each([
    'not a url',
    'ftp://api.taxjar.com/v2',
    'https://api.taxjar.com/v2?token=x',
    'https://api.taxjar.com/v2#x',
    'https://' + 'user:pass' + '@api.taxjar.com/v2',
  ])('refuses TAXJAR_BASE_URL %j', async (value) => {
    vi.stubEnv('TAXJAR_BASE_URL', value)

    await expect(provider.calculateTax(ORDER)).rejects.toThrow(
      /TAXJAR_BASE_URL must be an http\(s\) URL with no query, fragment or credentials/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'createProvider() refuses timeoutMs %s',
    (timeoutMs) => {
      expect(() => createProvider({ timeoutMs })).toThrow(RangeError)
    },
  )
})

describe('calculateTax', () => {
  it('POSTs the mapped order to /taxes and resolves the mapped result', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TAX_BODY))

    await expect(provider.calculateTax(ORDER)).resolves.toEqual(TAX_RESULT)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { init, headers } = fetchCall()
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(headers.get('Accept')).toBe('application/json')
    expect(JSON.parse(String(init.body))).toEqual({
      from_country: 'US',
      from_zip: '92093',
      from_state: 'CA',
      from_city: 'La Jolla',
      to_country: 'US',
      to_zip: '90002',
      to_state: 'CA',
      to_city: 'Los Angeles',
      shipping: 1.5,
      line_items: [{ id: '1', quantity: 1, unit_price: 15, product_tax_code: '20010' }],
    })
  })

  it('works through the core calculateTax() once bonded', async () => {
    setProvider(provider)
    mockFetch.mockResolvedValue(jsonResponse(200, TAX_BODY))

    await expect(calculateTax(ORDER)).resolves.toEqual(TAX_RESULT)
  })

  it('rejects input the core checks refuse, before any request', async () => {
    await expect(
      provider.calculateTax({
        ...ORDER,
        to: { country: 'US', state: 'CA', postalCode: '90002' },
      } as never),
    ).rejects.toThrow(/to has unknown field 'postalCode'/)
    await expect(provider.calculateTax({ ...ORDER, shipping: -1 })).rejects.toThrow(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("rejects input TaxJar's rules refuse, before any request", async () => {
    await expect(
      provider.calculateTax({ ...ORDER, to: { country: 'US', state: 'CA' } }),
    ).rejects.toThrow(/TaxJar needs to\.zip for a US destination/)
    await expect(
      provider.calculateTax({ ...ORDER, customerExemptionType: 'tax_exempt' }),
    ).rejects.toThrow(/customerExemptionType must be one of/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("throws TaxJarApiError with TaxJar's error fields for a non-2xx answer, untagged", async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(400, {
        error: 'Bad Request',
        detail: 'to_zip 90002 is not used within to_state NY',
        status: 400,
      }),
    )

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe(
      'TaxJar API error 400 (Bad Request: to_zip 90002 is not used within to_state NY)',
    )
    expect(error.status).toBe(400)
    expect(error.title).toBe('Bad Request')
    expect(error.detail).toBe('to_zip 90002 is not used within to_state NY')
    expect(error.body).toMatchObject({ error: 'Bad Request' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'calculateTax',
      error: { name: 'TaxJarHttp400' },
      detail: 'Bad Request',
    })
  })

  it('never reports the address, the detail or the token to telemetry', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(401, {
        error: 'Unauthorized',
        detail: `Not authorized for route 'POST /v2/taxes' (90002)`,
      }),
    )

    await rejection(provider.calculateTax(ORDER))

    const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
    expect(reported).toContain('TaxJarHttp401')
    expect(reported).not.toContain('90002')
    expect(reported).not.toContain(API_KEY)
  })

  it('keeps the start of a non-JSON error body', async () => {
    mockFetch.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe('TaxJar API error 502')
    expect(error.status).toBe(502)
    expect(error.title).toBeUndefined()
    expect(error.body).toBe('<html>bad gateway</html>')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'calculateTax',
      error: { name: 'TaxJarHttp502' },
    })
  })

  it('throws TaxJarApiError for a network failure, keeping the cause', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(cause)

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe('TaxJar request failed before a response arrived')
    expect(error.status).toBeUndefined()
    expect(error.cause).toBe(cause)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'calculateTax',
      error: { name: 'TaxJarNetworkError' },
    })
  })

  it('throws TaxJarApiError naming the timeout when the request is aborted', async () => {
    mockFetch.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))

    const error = await rejection(createProvider({ timeoutMs: 20_000 }).calculateTax(ORDER))
    expect(error.message).toBe('TaxJar request timed out after 20000 ms')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'calculateTax',
      error: { name: 'TaxJarTimeout' },
    })

    const byDefault = await rejection(provider.calculateTax(ORDER))
    expect(byDefault.message).toBe(`TaxJar request timed out after ${TAXJAR_TIMEOUT_MS} ms`)
  })

  it.each([
    ['not json', 'the body is not a JSON object'],
    ['[]', 'the body is not a JSON object'],
    ['', 'the body is not a JSON object'],
    [
      JSON.stringify({ tax: { ...TAX_BODY.tax, amount_to_collect: undefined } }),
      'tax.amount_to_collect is missing',
    ],
  ])('rejects an unusable 200 answer %j instead of returning a zero tax', async (text, problem) => {
    mockFetch.mockResolvedValue(new Response(text, { status: 200 }))

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toContain(`TaxJar returned an unusable answer: ${problem}`)
    expect(error.status).toBe(200)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'calculateTax',
      error: { name: 'TaxJarInvalidResponse' },
    })
  })
})

describe('getRate', () => {
  it('GETs /rates/{zip} with the query and resolves the mapped rate', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

    await expect(
      provider.getRate({ zip: '90404', country: 'us', state: 'ca', city: 'Santa Monica' }),
    ).resolves.toEqual({
      country: 'US',
      state: 'CA',
      zip: '90404',
      combinedRate: 0.1025,
      stateRate: 0.0625,
      countyRate: 0.01,
      cityRate: 0,
      freightTaxable: false,
    })

    const { url, init, headers } = fetchCall()
    expect(url).toBe(`${TAXJAR_DEFAULT_BASE_URL}/rates/90404?country=US&state=CA&city=Santa+Monica`)
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(init.redirect).toBe('error')
    expect(headers.get('Authorization')).toBe(`Bearer ${API_KEY}`)
    expect(headers.has('Content-Type')).toBe(false)
  })

  it('percent-encodes a postal code with a space', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { rate: { zip: 'V5K 0A1', country: 'CA', combined_rate: '0.12' } }),
    )

    await expect(getRateVia({ zip: 'V5K 0A1', country: 'CA' })).resolves.toMatchObject({
      zip: 'V5K 0A1',
      combinedRate: 0.12,
    })
    expect(fetchCall().url).toBe(`${TAXJAR_DEFAULT_BASE_URL}/rates/V5K%200A1?country=CA`)
  })

  it('reports a 404 for an unknown postal code under the getRate operation', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { error: 'Not Found', detail: 'Resource can not be found', status: 404 }),
    )

    const error = await rejection(provider.getRate({ zip: '00000', country: 'US' }))

    expect(error.status).toBe(404)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-taxjar',
      operation: 'getRate',
      error: { name: 'TaxJarHttp404' },
      detail: 'Not Found',
    })
  })

  it('rejects an address without a zip, before any request', async () => {
    await expect(provider.getRate({ country: 'US' })).rejects.toThrow(
      /address\.zip must be a non-empty postal code/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['../taxes', '90404?x=1', '90404/..', '%2e%2e', ''])(
    'fetchTaxJarRate() refuses a postal code %j that could leave the rates path',
    async (zip) => {
      await expect(fetchTaxJarRate({ zip, country: 'US' })).rejects.toThrow(
        /TaxJar rate lookups take one postal code of letters, digits, inner spaces and hyphens/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})

/**
 * Looks up a rate through the core `getTaxRate()` with the TaxJar provider bonded.
 * @param address - The lookup address.
 * @returns What the core resolves.
 */
const getRateVia = async (
  address: Parameters<typeof getTaxRate>[0],
): Promise<Awaited<ReturnType<typeof getTaxRate>>> => {
  setProvider(provider)
  return getTaxRate(address)
}
