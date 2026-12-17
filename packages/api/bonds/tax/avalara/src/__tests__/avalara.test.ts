/**
 * Tests for the Avalara AvaTax sales tax provider and its HTTP client.
 *
 * @module
 */

import { readFileSync } from 'node:fs'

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
  AVALARA_BOND_VERSION,
  AVALARA_CLIENT_HEADER,
  AVALARA_DEFAULT_BASE_URL,
  AVALARA_SANDBOX_BASE_URL,
  AVALARA_TIMEOUT_MS,
  AvalaraApiError,
  createProvider,
  fetchAvalaraRate,
  fetchAvalaraTransaction,
  provider,
  taxAvalaraSecretDefinitions,
  toAvalaraTransactionRequest,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ACCOUNT_ID = '2000123456'
const LICENSE_KEY = 'TESTLICENSEKEY0123'
const BASIC = `Basic ${Buffer.from(`${ACCOUNT_ID}:${LICENSE_KEY}`).toString('base64')}`

/** AvaTax's `POST /transactions/create` answer for `ORDER`. */
const TRANSACTION_BODY = {
  status: 'Temporary',
  type: 'SalesOrder',
  totalAmount: 105,
  totalTax: 7.75,
  totalTaxable: 100,
  lines: [
    {
      lineNumber: '1',
      tax: 7.75,
      taxableAmount: 100,
      sourcing: 'Destination',
      details: [
        { jurisdictionType: 'State', nonTaxableType: 'RateRule', rate: 0.06, tax: 6 },
        { jurisdictionType: 'County', nonTaxableType: 'RateRule', rate: 0.0025, tax: 0.25 },
        { jurisdictionType: 'Special', nonTaxableType: 'RateRule', rate: 0.015, tax: 1.5 },
      ],
    },
    {
      lineNumber: 'shipping',
      tax: 0,
      taxableAmount: 0,
      sourcing: 'Destination',
      details: [
        { jurisdictionType: 'State', nonTaxableType: 'ProductTaxabilityRule', rate: 0, tax: 0 },
      ],
    },
  ],
}

/** What the provider resolves for `TRANSACTION_BODY`. */
const TAX_RESULT = {
  orderTotalAmount: 105,
  taxableAmount: 100,
  amountToCollect: 7.75,
  rate: 0.0775,
  hasNexus: true,
  freightTaxable: false,
  taxSource: 'destination',
  breakdown: {
    stateTaxCollectable: 6,
    countyTaxCollectable: 0.25,
    specialTaxCollectable: 1.5,
  },
}

/** AvaTax's `GET /taxrates/bypostalcode` answer for 92612. */
const RATE_BODY = {
  totalRate: 0.0775,
  rates: [
    { rate: 0.06, name: 'CALIFORNIA', type: 'State' },
    { rate: 0.0025, name: 'ORANGE', type: 'County' },
    { rate: 0.015, name: 'ORANGE CO LOCAL TAX SL', type: 'Special' },
  ],
}

/** A core order to calculate. */
const ORDER = {
  from: { country: 'US', state: 'WA', zip: '98110', city: 'Bainbridge Island' },
  to: { country: 'US', state: 'CA', zip: '92612', city: 'Irvine', street: '18300 Von Karman Ave' },
  shipping: 5,
  lineItems: [{ id: 'sku-1', quantity: 2, unitPrice: 50, productTaxCode: 'P0000000' }],
}

/** AvaTax's error body for an address it cannot place. */
const ADDRESS_ERROR = {
  error: {
    code: 'InvalidAddress',
    message: 'The address value was incomplete.',
    target: 'IncorrectData',
    details: [
      {
        code: 'InvalidAddress',
        number: 309,
        message: 'The address value was incomplete.',
        description: 'The address value 18300 Von Karman Ave 92612 was incomplete.',
        severity: 'Error',
      },
    ],
  },
}

/**
 * Builds a JSON `Response` the way AvaTax answers.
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
 * Returns the parsed JSON body of one recorded fetch call.
 * @param index - Which call (default the first).
 * @returns The parsed body.
 */
const sentBody = (index = 0): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(String(fetchCall(index).init.body))
  if (typeof parsed !== 'object' || parsed === null) throw new Error('expected a JSON object')
  return { ...parsed }
}

/**
 * Runs a promise expected to reject with an `AvalaraApiError` and returns the error.
 * @param promise - The call under test.
 * @returns The error it rejected with.
 */
const rejection = async (promise: Promise<unknown>): Promise<AvalaraApiError> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(AvalaraApiError)
  if (!(error instanceof AvalaraApiError)) throw new Error('expected an AvalaraApiError')
  return error
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-17T23:30:00Z'))
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('AVALARA_ACCOUNT_ID', ACCOUNT_ID)
  vi.stubEnv('AVALARA_LICENSE_KEY', LICENSE_KEY)
  vi.stubEnv('AVALARA_COMPANY_CODE', '')
  vi.stubEnv('AVALARA_SANDBOX', '')
  vi.stubEnv('AVALARA_BASE_URL', '')
  unbond(BOND_TYPE)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('secrets', () => {
  it('registers the account ID and license key (required) and three optional settings', () => {
    expect(getSecretDefinition('AVALARA_ACCOUNT_ID')).toMatchObject({ required: true })
    expect(getSecretDefinition('AVALARA_LICENSE_KEY')).toMatchObject({ required: true })
    expect(getSecretDefinition('AVALARA_COMPANY_CODE')).toMatchObject({ required: false })
    expect(getSecretDefinition('AVALARA_SANDBOX')).toMatchObject({ required: false })
    expect(getSecretDefinition('AVALARA_BASE_URL')).toMatchObject({ required: false })
    expect(taxAvalaraSecretDefinitions.map((definition) => definition.key)).toEqual([
      'AVALARA_ACCOUNT_ID',
      'AVALARA_LICENSE_KEY',
      'AVALARA_COMPANY_CODE',
      'AVALARA_SANDBOX',
      'AVALARA_BASE_URL',
    ])
  })
})

describe('configuration', () => {
  it.each([
    ['AVALARA_ACCOUNT_ID', ''],
    ['AVALARA_ACCOUNT_ID', '   '],
    ['AVALARA_LICENSE_KEY', ''],
    ['AVALARA_LICENSE_KEY', ' \n'],
  ])('rejects both calls with a tagged config error while %s is %j', async (key, value) => {
    vi.stubEnv(key, value)

    for (const call of [
      provider.calculateTax(ORDER),
      provider.getRate({ zip: '92612', country: 'US' }),
    ]) {
      await expect(call).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining(`${key} is not set`),
      })
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses an account ID that is not a number without echoing it', async () => {
    vi.stubEnv('AVALARA_ACCOUNT_ID', 'SECRET-LOOKING-KEY')

    const error: unknown = await provider.calculateTax(ORDER).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/AVALARA_ACCOUNT_ID must be your numeric AvaTax account ID/)
    expect(String(error)).not.toContain('SECRET-LOOKING-KEY')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('sends trimmed Basic credentials and the client header to production by default', async () => {
    vi.stubEnv('AVALARA_ACCOUNT_ID', ` ${ACCOUNT_ID} `)
    vi.stubEnv('AVALARA_LICENSE_KEY', `${LICENSE_KEY}\n`)
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))

    await provider.calculateTax(ORDER)

    const { url, headers } = fetchCall()
    expect(url).toBe(`${AVALARA_DEFAULT_BASE_URL}/transactions/create?$include=Details`)
    expect(headers.get('Authorization')).toBe(BASIC)
    expect(headers.get('X-Avalara-Client')).toBe(AVALARA_CLIENT_HEADER)
  })

  it('reports the package version in the client header', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    )
    expect(manifest).toMatchObject({ version: AVALARA_BOND_VERSION })
    expect(AVALARA_CLIENT_HEADER).toBe(
      `molecule.dev; ${AVALARA_BOND_VERSION}; @molecule/api-tax-avalara; ${AVALARA_BOND_VERSION}`,
    )
  })

  it.each(['true', 'TRUE', '1', 'yes', ' on '])(
    'uses the sandbox when AVALARA_SANDBOX is %j',
    async (value) => {
      vi.stubEnv('AVALARA_SANDBOX', value)
      mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

      await provider.getRate({ zip: '92612', country: 'US' })

      expect(fetchCall().url).toBe(
        `${AVALARA_SANDBOX_BASE_URL}/taxrates/bypostalcode?country=US&postalCode=92612`,
      )
    },
  )

  it.each(['false', '0', 'no', 'OFF'])(
    'uses production when AVALARA_SANDBOX is %j',
    async (value) => {
      vi.stubEnv('AVALARA_SANDBOX', value)
      mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

      await provider.getRate({ zip: '92612', country: 'US' })

      expect(fetchCall().url.startsWith(`${AVALARA_DEFAULT_BASE_URL}/taxrates/`)).toBe(true)
    },
  )

  it('refuses an unrecognizable AVALARA_SANDBOX instead of silently using production', async () => {
    vi.stubEnv('AVALARA_SANDBOX', 'ture')

    await expect(provider.calculateTax(ORDER)).rejects.toThrow(
      /AVALARA_SANDBOX must be true or false .* got "ture"/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('uses AVALARA_BASE_URL without its trailing slash, over AVALARA_SANDBOX', async () => {
    vi.stubEnv('AVALARA_BASE_URL', 'http://localhost:4010/api/v2//')
    vi.stubEnv('AVALARA_SANDBOX', 'not-a-boolean')
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))

    await provider.calculateTax(ORDER)

    expect(fetchCall().url).toBe(
      'http://localhost:4010/api/v2/transactions/create?$include=Details',
    )
  })

  it.each([
    'not a url',
    'ftp://rest.avatax.com/api/v2',
    'https://rest.avatax.com/api/v2?key=x',
    'https://rest.avatax.com/api/v2#x',
    'https://' + 'user:pass' + '@rest.avatax.com/api/v2',
  ])('refuses AVALARA_BASE_URL %j', async (value) => {
    vi.stubEnv('AVALARA_BASE_URL', value)

    await expect(provider.calculateTax(ORDER)).rejects.toThrow(
      /AVALARA_BASE_URL must be an http\(s\) URL with no query, fragment or credentials/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('sends AVALARA_COMPANY_CODE as the companyCode, and none when unset', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, TRANSACTION_BODY))

    await provider.calculateTax(ORDER)
    vi.stubEnv('AVALARA_COMPANY_CODE', ' DEVGUIDE ')
    await provider.calculateTax(ORDER)

    expect(sentBody(0)).not.toHaveProperty('companyCode')
    expect(sentBody(1)).toMatchObject({ companyCode: 'DEVGUIDE' })
  })

  it('refuses an AVALARA_COMPANY_CODE longer than AvaTax allows', async () => {
    vi.stubEnv('AVALARA_COMPANY_CODE', 'C'.repeat(26))

    await expect(provider.calculateTax(ORDER)).rejects.toThrow(
      /AVALARA_COMPANY_CODE must be at most 25 characters/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'createProvider() refuses timeoutMs %s',
    (timeoutMs) => {
      expect(() => createProvider({ timeoutMs })).toThrow(RangeError)
    },
  )

  it('createProvider() refuses a blank or too-long shipping tax code or customer code', () => {
    expect(() => createProvider({ shippingTaxCode: ' ' })).toThrow(TypeError)
    expect(() => createProvider({ shippingTaxCode: 'F'.repeat(26) })).toThrow(RangeError)
    expect(() => createProvider({ customerCode: '' })).toThrow(TypeError)
    expect(() => createProvider({ customerCode: 'c'.repeat(51) })).toThrow(RangeError)
  })
})

describe('calculateTax', () => {
  it('POSTs an unrecorded SalesOrder dated today (UTC) and resolves the mapped result', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))

    await expect(provider.calculateTax(ORDER)).resolves.toEqual(TAX_RESULT)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { init, headers } = fetchCall()
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(headers.get('Accept')).toBe('application/json')
    expect(sentBody()).toEqual({
      type: 'SalesOrder',
      commit: false,
      date: '2026-12-17',
      customerCode: 'molecule-guest',
      addresses: {
        shipFrom: { city: 'Bainbridge Island', region: 'WA', country: 'US', postalCode: '98110' },
        shipTo: {
          line1: '18300 Von Karman Ave',
          city: 'Irvine',
          region: 'CA',
          country: 'US',
          postalCode: '92612',
        },
      },
      lines: [
        { number: '1', quantity: 2, amount: 100, taxCode: 'P0000000', ref1: 'sku-1' },
        { number: 'shipping', quantity: 1, amount: 5, taxCode: 'FR020100' },
      ],
    })
  })

  it('uses the shipping tax code and customer code given to createProvider()', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))

    await createProvider({ shippingTaxCode: 'FR020200', customerCode: 'cust-42' }).calculateTax(
      ORDER,
    )

    expect(sentBody()).toMatchObject({
      customerCode: 'cust-42',
      lines: [{ number: '1' }, { number: 'shipping', taxCode: 'FR020200' }],
    })
  })

  it('works through the core calculateTax() once bonded', async () => {
    setProvider(provider)
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))

    await expect(calculateTax(ORDER)).resolves.toEqual(TAX_RESULT)
  })

  it('resolves hasNexus false with no tax where the company has no nexus', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        totalAmount: 105,
        totalTax: 0,
        totalTaxable: 0,
        lines: TRANSACTION_BODY.lines.map((line) => ({
          ...line,
          tax: 0,
          taxableAmount: 0,
          details: [{ jurisdictionType: 'State', nonTaxableType: 'NexusRule', tax: 0 }],
        })),
      }),
    )

    await expect(provider.calculateTax(ORDER)).resolves.toMatchObject({
      amountToCollect: 0,
      hasNexus: false,
      freightTaxable: false,
    })
  })

  it('rejects input the core checks refuse, before any request', async () => {
    await expect(
      provider.calculateTax({
        ...ORDER,
        to: { country: 'US', state: 'CA', postalCode: '92612' },
      } as never),
    ).rejects.toThrow(/to has unknown field 'postalCode'/)
    await expect(provider.calculateTax({ ...ORDER, shipping: -1 })).rejects.toThrow(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("rejects input AvaTax's rules refuse, before any request", async () => {
    await expect(
      provider.calculateTax({ ...ORDER, to: { country: 'US', state: 'CA' } }),
    ).rejects.toThrow(/AvaTax needs to\.zip for a US destination/)
    await expect(
      provider.calculateTax({ ...ORDER, customerExemptionType: 'wholesale' }),
    ).rejects.toThrow(/is a TaxJar exemption type; AvaTax takes an entity use code instead/)
    await expect(provider.calculateTax({ ...ORDER, amount: 10000 })).rejects.toThrow(
      /amount \(10000\) matches neither the lineItems total/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("throws AvalaraApiError with AvaTax's error fields for a non-2xx answer, untagged", async () => {
    mockFetch.mockResolvedValue(jsonResponse(400, ADDRESS_ERROR))

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe(
      'AvaTax API error 400 (InvalidAddress: The address value was incomplete. — ' +
        'The address value 18300 Von Karman Ave 92612 was incomplete.)',
    )
    expect(error.status).toBe(400)
    expect(error.code).toBe('InvalidAddress')
    expect(error.detail).toBe(
      'The address value was incomplete. — The address value 18300 Von Karman Ave 92612 was incomplete.',
    )
    expect(error.body).toMatchObject({ error: { code: 'InvalidAddress' } })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'calculateTax',
      error: { name: 'AvalaraHttp400' },
      detail: 'InvalidAddress',
    })
  })

  it('never reports the address, the message or the credentials to telemetry', async () => {
    mockFetch.mockResolvedValue(jsonResponse(400, ADDRESS_ERROR))

    await rejection(provider.calculateTax(ORDER))

    const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
    expect(reported).toContain('AvalaraHttp400')
    expect(reported).not.toContain('92612')
    expect(reported).not.toContain('Von Karman')
    expect(reported).not.toContain('incomplete')
    expect(reported).not.toContain(LICENSE_KEY)
    expect(reported).not.toContain(ACCOUNT_ID)
  })

  it('reads an error with no details, and one whose detail repeats the message', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, {
        error: { code: 'AuthenticationException', message: 'Authentication failed.' },
      }),
    )
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, {
        error: {
          code: 'AuthenticationException',
          message: 'Authentication failed.',
          details: [{ description: 'Authentication failed.' }],
        },
      }),
    )

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await rejection(provider.calculateTax(ORDER))
      expect(error.message).toBe(
        'AvaTax API error 401 (AuthenticationException: Authentication failed.)',
      )
      expect(error.detail).toBe('Authentication failed.')
    }
  })

  it('keeps the start of a non-JSON error body', async () => {
    mockFetch.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe('AvaTax API error 502')
    expect(error.status).toBe(502)
    expect(error.code).toBeUndefined()
    expect(error.body).toBe('<html>bad gateway</html>')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'calculateTax',
      error: { name: 'AvalaraHttp502' },
    })
  })

  it('throws AvalaraApiError for a network failure, keeping the cause', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(cause)

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toBe('AvaTax request failed before a response arrived')
    expect(error.status).toBeUndefined()
    expect(error.cause).toBe(cause)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'calculateTax',
      error: { name: 'AvalaraNetworkError' },
    })
  })

  it('throws AvalaraApiError naming the timeout when the request is aborted', async () => {
    mockFetch.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))

    const error = await rejection(createProvider({ timeoutMs: 20_000 }).calculateTax(ORDER))
    expect(error.message).toBe('AvaTax request timed out after 20000 ms')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'calculateTax',
      error: { name: 'AvalaraTimeout' },
    })

    const byDefault = await rejection(provider.calculateTax(ORDER))
    expect(byDefault.message).toBe(`AvaTax request timed out after ${AVALARA_TIMEOUT_MS} ms`)
  })

  it.each([
    ['not json', 'the body is not a JSON object'],
    ['[]', 'the body is not a JSON object'],
    ['', 'the body is not a JSON object'],
    [JSON.stringify({ ...TRANSACTION_BODY, totalTax: undefined }), 'totalTax is missing'],
    [
      JSON.stringify({ ...TRANSACTION_BODY, lines: [TRANSACTION_BODY.lines[0]] }),
      "the shipping line 'shipping' is missing",
    ],
  ])('rejects an unusable 200 answer %j instead of returning a zero tax', async (text, problem) => {
    mockFetch.mockResolvedValue(new Response(text, { status: 200 }))

    const error = await rejection(provider.calculateTax(ORDER))

    expect(error.message).toContain(`AvaTax returned an unusable answer: ${problem}`)
    expect(error.status).toBe(200)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'calculateTax',
      error: { name: 'AvalaraInvalidResponse' },
    })
  })

  it('fetchAvalaraTransaction() keeps a companyCode the body already names', async () => {
    vi.stubEnv('AVALARA_COMPANY_CODE', 'FROM-ENV')
    mockFetch.mockResolvedValue(jsonResponse(200, TRANSACTION_BODY))
    const transaction = toAvalaraTransactionRequest(ORDER, { date: '2026-12-17' })

    await fetchAvalaraTransaction({ ...transaction, companyCode: 'OWN' })

    expect(sentBody()).toMatchObject({ companyCode: 'OWN' })
  })
})

describe('getRate', () => {
  it('GETs /taxrates/bypostalcode and resolves the mapped rate', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

    await expect(
      provider.getRate({ zip: '92612-1234', country: 'us', state: 'CA', city: 'Irvine' }),
    ).resolves.toEqual({
      country: 'US',
      zip: '92612',
      combinedRate: 0.0775,
      stateRate: 0.06,
      countyRate: 0.0025,
    })

    const { url, init, headers } = fetchCall()
    expect(url).toBe(
      `${AVALARA_DEFAULT_BASE_URL}/taxrates/bypostalcode?country=US&postalCode=92612`,
    )
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(init.redirect).toBe('error')
    expect(headers.get('Authorization')).toBe(BASIC)
    expect(headers.get('X-Avalara-Client')).toBe(AVALARA_CLIENT_HEADER)
    expect(headers.has('Content-Type')).toBe(false)
  })

  it('works through the core getTaxRate() once bonded', async () => {
    setProvider(provider)
    mockFetch.mockResolvedValue(jsonResponse(200, RATE_BODY))

    await expect(getTaxRate({ zip: '92612', country: 'US' })).resolves.toMatchObject({
      combinedRate: 0.0775,
    })
  })

  it('reports a rate limit under the getRate operation', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(429, { error: { code: 'RateLimitExceeded', message: 'Too many requests.' } }),
    )

    const error = await rejection(provider.getRate({ zip: '92612', country: 'US' }))

    expect(error.status).toBe(429)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'tax-avalara',
      operation: 'getRate',
      error: { name: 'AvalaraHttp429' },
      detail: 'RateLimitExceeded',
    })
  })

  it('rejects a country other than the US, and an address without a zip, before any request', async () => {
    await expect(provider.getRate({ zip: 'V5K 0A1', country: 'CA' })).rejects.toThrow(
      /AvaTax rate lookups cover US ZIP codes only/,
    )
    await expect(provider.getRate({ country: 'US' })).rejects.toThrow(
      /address\.zip must be a non-empty postal code/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['92612&country=CA', '../transactions', '9261', '926120', ''])(
    'fetchAvalaraRate() refuses a postal code %j that is not five digits',
    async (postalCode) => {
      await expect(fetchAvalaraRate({ postalCode, country: 'US' })).rejects.toThrow(
        /AvaTax rate lookups take a five-digit US ZIP code/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('fetchAvalaraRate() refuses a country other than the US', async () => {
    await expect(fetchAvalaraRate({ postalCode: '92612', country: 'CA' as never })).rejects.toThrow(
      /AvaTax rate lookups cover US ZIP codes only, got country "CA"/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
