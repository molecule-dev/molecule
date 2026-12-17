/**
 * Tests for Plaid webhook verification (`verifyWebhookJwt`), with real P-256
 * keys signing real ES256 JWTs.
 *
 * @module
 */

import { createHash, createHmac, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import {
  clearPlaidWebhookKeyCache,
  fetchCachedPlaidWebhookVerificationKey,
  fetchPlaidWebhookVerificationKey,
  PLAID_VERIFICATION_HEADER,
  PLAID_WEBHOOK_CLOCK_SKEW_SECONDS,
  PLAID_WEBHOOK_KEY_CACHE_TTL_MS,
  PLAID_WEBHOOK_MAX_AGE_SECONDS,
  PlaidApiError,
  type PlaidWebhookKeyFetcher,
  PlaidWebhookVerificationError,
  type PlaidWebhookVerificationFailure,
  type PlaidWebhookVerificationKey,
  verifyWebhookJwt,
} from '../index.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const NOW_SECONDS = 1_797_000_000
const KID = '6c5516e1-92dc-479e-a8ff-5a51992e0001'

/** Plaid sends pretty-printed JSON; the hash covers these exact bytes. */
const RAW_BODY = `{
  "environment": "sandbox",
  "error": null,
  "item_id": "M5eVJqLnv3tbzdngLDp9FL5OlDNxlNhlE55op",
  "new_transactions": 0,
  "webhook_code": "SYNC_UPDATES_AVAILABLE",
  "webhook_type": "TRANSACTIONS"
}`

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' })

/**
 * Exports a public key as the JWK Plaid's key endpoint returns.
 * @param key - The P-256 public key.
 * @param overrides - Fields to change.
 * @returns The verification key.
 */
const plaidJwk = (
  key: KeyObject,
  overrides: Partial<Record<keyof PlaidWebhookVerificationKey, unknown>> = {},
): PlaidWebhookVerificationKey => {
  const jwk = key.export({ format: 'jwk' })
  return {
    alg: 'ES256',
    crv: 'P-256',
    kid: KID,
    kty: 'EC',
    use: 'sig',
    x: String(jwk.x),
    y: String(jwk.y),
    created_at: NOW_SECONDS - 86_400,
    expired_at: null,
    ...overrides,
  } as PlaidWebhookVerificationKey
}

/**
 * Base64url-encodes a JSON value.
 * @param value - The value.
 * @returns The segment.
 */
const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Hex SHA-256 of a body, as Plaid puts it in `request_body_sha256`.
 * @param body - The raw body.
 * @returns The hex digest.
 */
const sha256Hex = (body: string): string => createHash('sha256').update(body).digest('hex')

/**
 * Signs a JWT the way Plaid does (ES256, IEEE P1363 signature).
 * @param options - Header/payload overrides and the signing key.
 * @param options.header - Header fields to change.
 * @param options.payload - Payload fields to change.
 * @param options.key - The private key to sign with.
 * @returns The compact JWT.
 */
const signJwt = ({
  header = {},
  payload = {},
  key = privateKey,
}: {
  header?: Record<string, unknown>
  payload?: Record<string, unknown>
  key?: KeyObject
} = {}): string => {
  const head = segment({ alg: 'ES256', kid: KID, typ: 'JWT', ...header })
  const body = segment({ iat: NOW_SECONDS, request_body_sha256: sha256Hex(RAW_BODY), ...payload })
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), {
    key,
    dsaEncoding: 'ieee-p1363',
  })
  return `${head}.${body}.${signature.toString('base64url')}`
}

/**
 * A key fetcher that returns a fixed key.
 * @param key - The key to return.
 * @returns The fetcher mock.
 */
const fetcherReturning = (
  key: PlaidWebhookVerificationKey = plaidJwk(publicKey),
): ReturnType<typeof vi.fn<PlaidWebhookKeyFetcher>> =>
  vi.fn<PlaidWebhookKeyFetcher>().mockResolvedValue(key)

/**
 * Runs a verification that must fail and returns its error.
 * @param run - The call expected to reject.
 * @returns The rejection value.
 */
const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

/**
 * Asserts a verification fails with a given reason.
 * @param run - The call expected to reject.
 * @param reason - The expected `reason`.
 * @returns The error.
 */
const expectFailure = async (
  run: () => Promise<unknown>,
  reason: PlaidWebhookVerificationFailure,
): Promise<PlaidWebhookVerificationError> => {
  const error = await rejectionOf(run)
  expect(error).toBeInstanceOf(PlaidWebhookVerificationError)
  if (!(error instanceof PlaidWebhookVerificationError)) throw new Error('wrong error class')
  expect(error.reason).toBe(reason)
  expect(error.name).toBe('PlaidWebhookVerificationError')
  return error
}

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('verifyWebhookJwt', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers({ toFake: ['Date'], now: NOW_SECONDS * 1000 })
    vi.stubGlobal('fetch', mockFetch)
    process.env = {
      ...originalEnv,
      PLAID_CLIENT_ID: 'client-id',
      PLAID_SECRET: 'plaid-secret-value',
    }
    delete process.env.PLAID_ENV
    delete process.env.PLAID_BASE_URL
    clearPlaidWebhookKeyCache()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('a genuine webhook', () => {
    it('returns the parsed body after looking up the key by kid', async () => {
      const fetcher = fetcherReturning()

      const event = await verifyWebhookJwt(RAW_BODY, signJwt(), fetcher)

      expect(event).toEqual(JSON.parse(RAW_BODY))
      expect(event.webhook_type).toBe('TRANSACTIONS')
      expect(event.webhook_code).toBe('SYNC_UPDATES_AVAILABLE')
      expect(event.item_id).toBe('M5eVJqLnv3tbzdngLDp9FL5OlDNxlNhlE55op')
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(KID)
    })

    it('accepts the raw body as a Buffer', async () => {
      await expect(
        verifyWebhookJwt(Buffer.from(RAW_BODY), signJwt(), fetcherReturning()),
      ).resolves.toMatchObject({ webhook_type: 'TRANSACTIONS' })
    })

    it('accepts the header the way Node may hand it over (a one-element array)', async () => {
      await expect(
        verifyWebhookJwt(RAW_BODY, [signJwt()], fetcherReturning()),
      ).resolves.toMatchObject({ webhook_code: 'SYNC_UPDATES_AVAILABLE' })
    })

    it('accepts an upper-case hex body hash', async () => {
      const jwt = signJwt({ payload: { request_body_sha256: sha256Hex(RAW_BODY).toUpperCase() } })

      await expect(verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning())).resolves.toBeDefined()
    })

    it('accepts a key whose optional alg/use/kid fields are absent', async () => {
      const key = plaidJwk(publicKey, { alg: undefined, use: undefined, kid: undefined })

      await expect(
        verifyWebhookJwt(RAW_BODY, signJwt(), fetcherReturning(key)),
      ).resolves.toBeDefined()
    })

    it('names the header constant Node uses', () => {
      expect(PLAID_VERIFICATION_HEADER).toBe('plaid-verification')
    })
  })

  describe('the iat window', () => {
    it(`accepts a webhook exactly ${PLAID_WEBHOOK_MAX_AGE_SECONDS} s old`, async () => {
      const jwt = signJwt({ payload: { iat: NOW_SECONDS - PLAID_WEBHOOK_MAX_AGE_SECONDS } })

      await expect(verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning())).resolves.toBeDefined()
    })

    it('refuses a webhook one second past five minutes, without fetching a key', async () => {
      const fetcher = fetcherReturning()
      const jwt = signJwt({ payload: { iat: NOW_SECONDS - PLAID_WEBHOOK_MAX_AGE_SECONDS - 1 } })

      await expectFailure(() => verifyWebhookJwt(RAW_BODY, jwt, fetcher), 'stale')
      expect(fetcher).not.toHaveBeenCalled()
    })

    it('tolerates clock skew up to the limit and refuses beyond it', async () => {
      const edge = signJwt({ payload: { iat: NOW_SECONDS + PLAID_WEBHOOK_CLOCK_SKEW_SECONDS } })
      const beyond = signJwt({
        payload: { iat: NOW_SECONDS + PLAID_WEBHOOK_CLOCK_SKEW_SECONDS + 1 },
      })

      await expect(verifyWebhookJwt(RAW_BODY, edge, fetcherReturning())).resolves.toBeDefined()
      await expectFailure(() => verifyWebhookJwt(RAW_BODY, beyond, fetcherReturning()), 'stale')
    })

    it.each([undefined, '1797000000', null, Number.POSITIVE_INFINITY])(
      'refuses iat=%s',
      async (iat) => {
        const jwt = signJwt({ payload: { iat } })

        await expectFailure(() => verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning()), 'stale')
      },
    )

    it('refuses a replay of a once-valid webhook after the window passes', async () => {
      const jwt = signJwt()
      await expect(verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning())).resolves.toBeDefined()

      vi.setSystemTime((NOW_SECONDS + PLAID_WEBHOOK_MAX_AGE_SECONDS + 1) * 1000)

      await expectFailure(() => verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning()), 'stale')
    })
  })

  describe('the body hash', () => {
    it('refuses a re-serialized body (the parsed req.body trap) and says how to fix it', async () => {
      const reserialized = JSON.stringify(JSON.parse(RAW_BODY))

      const error = await expectFailure(
        () => verifyWebhookJwt(reserialized, signJwt(), fetcherReturning()),
        'body-mismatch',
      )
      expect(error.message).toMatch(/raw body exactly as received/)
    })

    it('refuses a tampered body', async () => {
      const tampered = RAW_BODY.replace('"new_transactions": 0', '"new_transactions": 9')

      await expectFailure(
        () => verifyWebhookJwt(tampered, signJwt(), fetcherReturning()),
        'body-mismatch',
      )
    })

    it.each([undefined, 'not-hex', sha256Hex(RAW_BODY).slice(0, 63), 42])(
      'refuses request_body_sha256=%s',
      async (claim) => {
        const jwt = signJwt({ payload: { request_body_sha256: claim } })

        await expectFailure(
          () => verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning()),
          'body-mismatch',
        )
      },
    )
  })

  describe('the algorithm and header', () => {
    it.each(['none', 'HS256', 'RS256', 'ES384', 'es256', '', undefined])(
      'refuses alg=%s without fetching a key',
      async (alg) => {
        const fetcher = fetcherReturning()

        await expectFailure(
          () => verifyWebhookJwt(RAW_BODY, signJwt({ header: { alg } }), fetcher),
          'unsupported-alg',
        )
        expect(fetcher).not.toHaveBeenCalled()
      },
    )

    it('refuses an HS256 token MACed with the public key (algorithm confusion)', async () => {
      const head = segment({ alg: 'HS256', kid: KID, typ: 'JWT' })
      const body = segment({ iat: NOW_SECONDS, request_body_sha256: sha256Hex(RAW_BODY) })
      const publicPem = publicKey.export({ format: 'pem', type: 'spki' })
      const mac = createHmac('sha256', publicPem).update(`${head}.${body}`).digest('base64url')

      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, `${head}.${body}.${mac}`, fetcherReturning()),
        'unsupported-alg',
      )
    })

    it.each([
      ['no kid', { kid: undefined }],
      ['an empty kid', { kid: '' }],
      ['a numeric kid', { kid: 7 }],
      ['an oversized kid', { kid: 'k'.repeat(257) }],
      ['crit extensions', { crit: ['b64'], b64: false }],
    ])('refuses a header with %s', async (_label, header) => {
      const fetcher = fetcherReturning()

      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, signJwt({ header }), fetcher),
        'malformed-jwt',
      )
      expect(fetcher).not.toHaveBeenCalled()
    })

    it.each([undefined, null, '', '   ', [], ['a.b.c', 'd.e.f']])(
      'refuses a missing or repeated header (%o)',
      async (header) => {
        await expectFailure(
          () => verifyWebhookJwt(RAW_BODY, header, fetcherReturning()),
          'missing-header',
        )
      },
    )

    it.each([
      ['two segments', 'aaa.bbb'],
      ['four segments', 'aaa.bbb.ccc.ddd'],
      ['an empty segment', 'aaa..ccc'],
      ['non-base64url characters', 'aa+a.bb/b.cc=c'],
      ['an oversized token', `${'a'.repeat(5000)}.${'b'.repeat(5000)}.c`],
      ['a header that is not JSON', `${Buffer.from('nope').toString('base64url')}.e30.c2ln`],
      ['a JSON array header', `${segment([1])}.${segment({})}.c2ln`],
    ])('refuses a JWT with %s', async (_label, jwt) => {
      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, jwt, fetcherReturning()),
        'malformed-jwt',
      )
    })

    it('refuses a DER-encoded (non-JWS) signature', async () => {
      const head = segment({ alg: 'ES256', kid: KID })
      const body = segment({ iat: NOW_SECONDS, request_body_sha256: sha256Hex(RAW_BODY) })
      const der = sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')

      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, `${head}.${body}.${der}`, fetcherReturning()),
        'malformed-jwt',
      )
    })
  })

  describe('the signature', () => {
    it('refuses a token signed by a different key', async () => {
      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, signJwt({ key: other.privateKey }), fetcherReturning()),
        'bad-signature',
      )
    })

    it('refuses a payload swapped under a genuine signature', async () => {
      const [head, , signature] = signJwt().split('.')
      const forgedPayload = segment({
        iat: NOW_SECONDS,
        request_body_sha256: sha256Hex('{"webhook_type":"ITEM","webhook_code":"ERROR"}'),
      })

      await expectFailure(
        () =>
          verifyWebhookJwt(
            '{"webhook_type":"ITEM","webhook_code":"ERROR"}',
            `${head}.${forgedPayload}.${signature}`,
            fetcherReturning(),
          ),
        'bad-signature',
      )
    })

    it('refuses a flipped signature byte', async () => {
      const [head, body, signature = ''] = signJwt().split('.')
      const bytes = Buffer.from(signature, 'base64url')
      bytes[10] = (bytes[10] ?? 0) ^ 0xff

      await expectFailure(
        () =>
          verifyWebhookJwt(
            RAW_BODY,
            `${head}.${body}.${bytes.toString('base64url')}`,
            fetcherReturning(),
          ),
        'bad-signature',
      )
    })
  })

  describe('the verification key', () => {
    it('refuses a key Plaid has retired', async () => {
      const key = plaidJwk(publicKey, { expired_at: NOW_SECONDS - 60 })

      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, signJwt(), fetcherReturning(key)),
        'expired-key',
      )
    })

    it.each([
      ['an RSA key type', { kty: 'RSA' }],
      ['another curve', { crv: 'P-384' }],
      ['another algorithm', { alg: 'RS256' }],
      ['an encryption key', { use: 'enc' }],
      ['a different kid', { kid: 'other-kid' }],
      ['a missing x', { x: undefined }],
      ['a non-base64url y', { y: 'not base64url!' }],
      ['a point off the curve', { x: Buffer.alloc(32, 1).toString('base64url') }],
    ])('refuses %s', async (_label, overrides) => {
      await expectFailure(
        () =>
          verifyWebhookJwt(RAW_BODY, signJwt(), fetcherReturning(plaidJwk(publicKey, overrides))),
        'invalid-key',
      )
    })

    it('lets a key-fetch failure propagate unchanged (answer 500 so Plaid retries)', async () => {
      const outage = new PlaidApiError('Plaid webhookVerificationKeyGet failed: HTTP 500', {
        operation: 'webhookVerificationKeyGet',
        status: 500,
      })
      const fetcher = vi.fn<PlaidWebhookKeyFetcher>().mockRejectedValue(outage)

      await expect(verifyWebhookJwt(RAW_BODY, signJwt(), fetcher)).rejects.toBe(outage)
    })
  })

  describe('the body', () => {
    it('refuses a parsed object passed as rawBody, naming the fix, before anything else', async () => {
      const fetcher = fetcherReturning()
      const parsed: unknown = JSON.parse(RAW_BODY)

      const error = await expectFailure(
        // @ts-expect-error — the trap under test: handing over the parsed req.body.
        () => verifyWebhookJwt(parsed, signJwt(), fetcher),
        'invalid-body',
      )
      expect(error.message).toMatch(/req\.rawBody/)
      expect(fetcher).not.toHaveBeenCalled()
    })

    it.each([
      ['not JSON', 'webhook=1'],
      ['a JSON array', '[1,2]'],
      ['missing webhook_code', '{"webhook_type":"ITEM"}'],
    ])('refuses a signed body that is %s', async (_label, body) => {
      const jwt = signJwt({ payload: { request_body_sha256: sha256Hex(body) } })

      await expectFailure(() => verifyWebhookJwt(body, jwt, fetcherReturning()), 'invalid-body')
    })
  })

  describe('the default key fetcher', () => {
    /**
     * A `/webhook_verification_key/get` response for the test key.
     * @param overrides - Key fields to change.
     * @returns The response.
     */
    const keyResponse = (overrides: Record<string, unknown> = {}): Response =>
      jsonResponse(200, { key: { ...plaidJwk(publicKey), ...overrides }, request_id: 'req-key' })

    it('fetches the key from Plaid by kid with the bond credentials', async () => {
      mockFetch.mockResolvedValueOnce(keyResponse())

      await expect(verifyWebhookJwt(RAW_BODY, signJwt())).resolves.toMatchObject({
        webhook_type: 'TRANSACTIONS',
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [url, init] = mockFetch.mock.calls[0] ?? []
      expect(String(url)).toBe('https://sandbox.plaid.com/webhook_verification_key/get')
      expect(JSON.parse(String(init?.body))).toEqual({ key_id: KID })
      expect(new Headers(init?.headers).get('PLAID-SECRET')).toBe('plaid-secret-value')
      expect(init?.redirect).toBe('error')
    })

    it('caches the key, so a burst of webhooks costs one Plaid call', async () => {
      mockFetch.mockImplementation(async () => keyResponse())

      await Promise.all([
        verifyWebhookJwt(RAW_BODY, signJwt()),
        verifyWebhookJwt(RAW_BODY, signJwt()),
      ])
      await verifyWebhookJwt(RAW_BODY, signJwt())

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('fetches the key again after the cache TTL, so a retired key stops being trusted', async () => {
      mockFetch.mockResolvedValueOnce(keyResponse())
      mockFetch.mockResolvedValueOnce(keyResponse({ expired_at: NOW_SECONDS }))
      await verifyWebhookJwt(RAW_BODY, signJwt())

      const later = NOW_SECONDS + PLAID_WEBHOOK_KEY_CACHE_TTL_MS / 1000
      vi.setSystemTime(later * 1000)

      await expectFailure(
        () => verifyWebhookJwt(RAW_BODY, signJwt({ payload: { iat: later } })),
        'expired-key',
      )
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('does not cache a failed fetch', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { error_type: 'INVALID_INPUT', error_code: 'INVALID_FIELD' }),
      )
      mockFetch.mockResolvedValueOnce(keyResponse())

      await expect(verifyWebhookJwt(RAW_BODY, signJwt())).rejects.toBeInstanceOf(PlaidApiError)
      await expect(verifyWebhookJwt(RAW_BODY, signJwt())).resolves.toBeDefined()
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('clearPlaidWebhookKeyCache forgets cached keys', async () => {
      mockFetch.mockImplementation(async () => keyResponse())

      await fetchCachedPlaidWebhookVerificationKey(KID)
      clearPlaidWebhookKeyCache()
      await fetchCachedPlaidWebhookVerificationKey(KID)

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('keeps keys from different Plaid hosts apart', async () => {
      mockFetch.mockImplementation(async () => keyResponse())

      await fetchCachedPlaidWebhookVerificationKey(KID)
      process.env.PLAID_ENV = 'production'
      await fetchCachedPlaidWebhookVerificationKey(KID)

      expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
        'https://sandbox.plaid.com/webhook_verification_key/get',
        'https://production.plaid.com/webhook_verification_key/get',
      ])
    })

    it('narrows the key and keeps a numeric expired_at', async () => {
      mockFetch.mockResolvedValueOnce(keyResponse({ expired_at: 1_700_000_000 }))

      await expect(fetchPlaidWebhookVerificationKey(KID)).resolves.toEqual(
        plaidJwk(publicKey, { expired_at: 1_700_000_000 }),
      )
    })

    it.each([
      ['no key', { request_id: 'r' }],
      ['a key without x', { key: { ...plaidJwk(publicKey), x: undefined } }],
      ['a string created_at', { key: { ...plaidJwk(publicKey), created_at: 'yesterday' } }],
      ['a string expired_at', { key: { ...plaidJwk(publicKey), expired_at: 'soon' } }],
    ])('throws PlaidApiError for a response with %s', async (_label, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

      const error = await rejectionOf(() => fetchPlaidWebhookVerificationKey(KID))

      expect(error).toBeInstanceOf(PlaidApiError)
      expect(error).toMatchObject({ operation: 'webhookVerificationKeyGet' })
    })

    it('needs the Plaid credentials (tagged config error, no request)', async () => {
      delete process.env.PLAID_SECRET

      const error = await rejectionOf(() => verifyWebhookJwt(RAW_BODY, signJwt()))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
