/**
 * Service account authentication: credential resolution, the RS256 JWT, and the cached token
 * exchange.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildServiceAccountJwt,
  createAccessTokenSource,
  GCS_DEFAULT_TOKEN_URI,
  GCS_SCOPE,
  resolveCredentials,
  rsaSha256Sign,
} from '../auth.js'
import { GcsApiError } from '../transport.js'
import {
  ACCESS_TOKEN,
  bodyBytes,
  CLIENT_EMAIL,
  decodeJwt,
  jsonResponse,
  keys,
  serviceAccountJson,
  TOKEN_URI,
  tokenResponse,
} from './helpers.js'

const mockFetch = vi.fn<typeof fetch>()

/** The env vars this bond reads, cleared before every test. */
const GCS_ENV = [
  'GCS_BUCKET',
  'GCS_SERVICE_ACCOUNT_JSON',
  'GCS_PROJECT_ID',
  'GCS_CLIENT_EMAIL',
  'GCS_PRIVATE_KEY',
  'GCS_BASE_URL',
]

const creds = { clientEmail: CLIENT_EMAIL, privateKey: keys.privateKey, tokenUri: TOKEN_URI }

describe('resolveCredentials', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    for (const name of GCS_ENV) vi.stubEnv(name, '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('uses explicit credentials first, normalizing \\n escapes and defaulting the token URI', () => {
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson({ client_email: 'env@x.iam' }))
    const escaped = keys.privateKey.replace(/\n/g, '\\n')
    expect(resolveCredentials({ clientEmail: 'own@x.iam', privateKey: escaped })).toEqual({
      clientEmail: 'own@x.iam',
      privateKey: keys.privateKey,
      tokenUri: GCS_DEFAULT_TOKEN_URI,
    })
  })

  it("prefers a store's own key file JSON over the environment", () => {
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson({ client_email: 'env@x.iam' }))
    const own = serviceAccountJson({ client_email: 'own@x.iam', token_uri: 'https://t.example/x' })
    expect(resolveCredentials(undefined, own)).toEqual({
      clientEmail: 'own@x.iam',
      privateKey: keys.privateKey,
      tokenUri: 'https://t.example/x',
    })
  })

  it('reads GCS_SERVICE_ACCOUNT_JSON at call time', () => {
    expect(() => resolveCredentials()).toThrow(/GCS_SERVICE_ACCOUNT_JSON is not set/)
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson())
    expect(resolveCredentials().clientEmail).toBe(CLIENT_EMAIL)
  })

  it('falls back to GCS_CLIENT_EMAIL + GCS_PRIVATE_KEY with literal \\n escapes', () => {
    vi.stubEnv('GCS_CLIENT_EMAIL', CLIENT_EMAIL)
    vi.stubEnv('GCS_PRIVATE_KEY', keys.privateKey.replace(/\n/g, '\\n'))
    expect(resolveCredentials()).toEqual({
      clientEmail: CLIENT_EMAIL,
      privateKey: keys.privateKey,
      tokenUri: GCS_DEFAULT_TOKEN_URI,
    })
  })

  it('throws a tagged 503 naming GCS_SERVICE_ACCOUNT_JSON when nothing is configured', () => {
    let thrown: unknown
    try {
      resolveCredentials()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toMatch(/^GCS_SERVICE_ACCOUNT_JSON is not set/)
  })

  it('names the missing half of the email + key pair', () => {
    vi.stubEnv('GCS_CLIENT_EMAIL', CLIENT_EMAIL)
    expect(() => resolveCredentials()).toThrow(/^GCS_PRIVATE_KEY is not set/)
    vi.stubEnv('GCS_CLIENT_EMAIL', '')
    vi.stubEnv('GCS_PRIVATE_KEY', keys.privateKey)
    expect(() => resolveCredentials()).toThrow(/^GCS_CLIENT_EMAIL is not set/)
  })

  it('names the key file when it lacks a private key', () => {
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', JSON.stringify({ client_email: CLIENT_EMAIL }))
    expect(() => resolveCredentials()).toThrow(/^GCS_SERVICE_ACCOUNT_JSON is not set/)
  })

  it('refuses malformed key file JSON without echoing any of it', () => {
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', '{"private_key": "SECRET-KEY-MATERIAL", oops')
    let thrown: unknown
    try {
      resolveCredentials()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    const error = thrown as Error
    expect(error.message).toMatch(/^GCS_SERVICE_ACCOUNT_JSON is not a service account key file/)
    expect(error.message).not.toContain('SECRET-KEY-MATERIAL')
    expect(error.cause).toBeUndefined()
  })

  it('refuses JSON that is not an object', () => {
    expect(() => resolveCredentials(undefined, '"just a string"')).toThrow(
      /^serviceAccountJson is not a service account key file/,
    )
  })
})

describe('buildServiceAccountJwt', () => {
  it('signs the claims Google expects with RS256', () => {
    const jwt = buildServiceAccountJwt(creds, 1_700_000_000)
    const decoded = decodeJwt(jwt)
    expect(decoded.valid).toBe(true)
    expect(decoded.header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decoded.claims).toEqual({
      iss: CLIENT_EMAIL,
      sub: CLIENT_EMAIL,
      scope: GCS_SCOPE,
      aud: TOKEN_URI,
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    })
  })
})

describe('rsaSha256Sign', () => {
  it('explains an unreadable private key without echoing it', () => {
    let thrown: unknown
    try {
      rsaSha256Sign('not-a-pem-key', 'data')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toMatch(/private key could not be read — set GCS_PRIVATE_KEY/)
    expect((thrown as Error).message).not.toContain('not-a-pem-key')
  })
})

describe('createAccessTokenSource', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('exchanges a signed JWT at the token endpoint and caches the token', async () => {
    mockFetch.mockImplementation(async () => tokenResponse())
    const tokens = createAccessTokenSource()

    expect(await tokens.get(creds, 1_000)).toBe(ACCESS_TOKEN)
    expect(await tokens.get(creds, 1_000)).toBe(ACCESS_TOKEN)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe(TOKEN_URI)
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams((await bodyBytes(init)).toString())
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const decoded = decodeJwt(form.get('assertion') ?? '')
    expect(decoded.valid).toBe(true)
    expect(decoded.claims.scope).toBe(GCS_SCOPE)
  })

  it('refreshes a token within a minute of its expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    mockFetch
      .mockResolvedValueOnce(tokenResponse('first', 3600))
      .mockResolvedValueOnce(tokenResponse('second', 3600))
    const tokens = createAccessTokenSource()

    expect(await tokens.get(creds, 1_000)).toBe('first')
    vi.advanceTimersByTime(3_540_000 - 1)
    expect(await tokens.get(creds, 1_000)).toBe('first')
    vi.advanceTimersByTime(2)
    expect(await tokens.get(creds, 1_000)).toBe('second')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shares one exchange between concurrent requests', async () => {
    let release: (response: Response) => void = () => undefined
    mockFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const tokens = createAccessTokenSource()

    const all = Promise.all([tokens.get(creds, 1_000), tokens.get(creds, 1_000)])
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    release(tokenResponse())

    expect(await all).toEqual([ACCESS_TOKEN, ACCESS_TOKEN])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('exchanges again for other credentials and after invalidate()', async () => {
    mockFetch.mockImplementation(async () => tokenResponse())
    const tokens = createAccessTokenSource()

    await tokens.get(creds, 1_000)
    await tokens.get({ ...creds, clientEmail: 'other@x.iam' }, 1_000)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    tokens.invalidate()
    await tokens.get({ ...creds, clientEmail: 'other@x.iam' }, 1_000)
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it("throws GcsApiError with OAuth2's reason on a refused exchange", async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400),
    )
    const error = await createAccessTokenSource()
      .get(creds, 1_000)
      .catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(GcsApiError)
    expect(error).toMatchObject({
      status: 400,
      code: 'invalid_grant',
      body: { reason: 'invalid_grant', message: 'Invalid JWT Signature.' },
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })

  it('throws GcsApiError when the answer carries no access token', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ token_type: 'Bearer' }))
    await expect(createAccessTokenSource().get(creds, 1_000)).rejects.toThrow(
      /carried no access_token/,
    )
  })

  it('does not cache a failed exchange', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 400))
      .mockResolvedValueOnce(tokenResponse())
    const tokens = createAccessTokenSource()

    await expect(tokens.get(creds, 1_000)).rejects.toBeInstanceOf(GcsApiError)
    expect(await tokens.get(creds, 1_000)).toBe(ACCESS_TOKEN)
  })
})
