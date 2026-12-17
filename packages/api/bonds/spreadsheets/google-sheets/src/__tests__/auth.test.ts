/**
 * Tests for credential resolution, service account JWTs, the refresh-token
 * flow and the access token cache.
 *
 * @module
 */

import { generateKeyPairSync } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  clearAccessTokenCache,
  createProvider,
  GOOGLE_SHEETS_SCOPE,
  GOOGLE_TOKEN_URL,
  GoogleSheetsApiError,
  parseServiceAccountJson,
  signServiceAccountJwt,
  TOKEN_EXPIRY_SKEW_MS,
} from '../index.js'
import {
  callAt,
  callLines,
  decodeJwt,
  googleError,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  SERVICE_ACCOUNT,
  SERVICE_ACCOUNT_JSON,
  SPREADSHEET_ID,
  STATIC_TOKEN,
  tokenResponse,
  useSheetsTestEnv,
} from './helpers.js'

const VALUES_PATH = `/v4/spreadsheets/${SPREADSHEET_ID}/values/A1`
const READ_LINE = `GET sheets.googleapis.com${VALUES_PATH}`
const TOKEN_LINE = 'POST oauth2.googleapis.com/token'

/** A successful read of one cell. */
const readOk = (): Response => jsonResponse(200, { range: 'Sheet1!A1', values: [['x']] })

/** Reads A1 through a provider. */
const readA1 = (provider = createProvider()): Promise<unknown> =>
  provider.readRange(SPREADSHEET_ID, 'A1')

describe('service account credentials', () => {
  useSheetsTestEnv()

  it('signs an RS256 JWT, exchanges it for a token and sends that token to the Sheets API', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk())
    const before = Math.floor(Date.now() / 1000)

    await expect(readA1()).resolves.toEqual([['x']])

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE])
    const tokenCall = callAt(0)
    expect(tokenCall.url.href).toBe(GOOGLE_TOKEN_URL)
    expect(tokenCall.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(tokenCall.init.redirect).toBe('error')
    expect(tokenCall.init.signal).toBeInstanceOf(AbortSignal)
    const form = tokenCall.body as Record<string, string>
    expect(Object.keys(form).sort()).toEqual(['assertion', 'grant_type'])
    expect(form.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')

    const jwt = decodeJwt(form.assertion as string)
    expect(jwt.signatureValid).toBe(true)
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: SERVICE_ACCOUNT.private_key_id })
    expect(jwt.claims).toMatchObject({
      iss: SERVICE_ACCOUNT.client_email,
      scope: GOOGLE_SHEETS_SCOPE,
      aud: GOOGLE_TOKEN_URL,
    })
    const iat = jwt.claims.iat as number
    expect(iat).toBeGreaterThanOrEqual(before)
    expect(jwt.claims.exp).toBe(iat + 3600)

    expect(callAt(1).headers.get('authorization')).toBe('Bearer ya29.minted-1')
  })

  it('never sends the private key anywhere', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk())

    await readA1()

    const keyBody = SERVICE_ACCOUNT.private_key.split('\n')[1] as string
    for (const [input, init] of mockFetch.mock.calls) {
      expect(String(input)).not.toContain(keyBody)
      expect(String(init?.body ?? '')).not.toContain(keyBody)
    }
  })

  it('accepts the key file base64-encoded', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON =
      Buffer.from(SERVICE_ACCOUNT_JSON).toString('base64')
    respondWith(tokenResponse('ya29.minted-1'), readOk())

    await expect(readA1()).resolves.toEqual([['x']])
    const form = callAt(0).body as Record<string, string>
    expect(decodeJwt(form.assertion as string).signatureValid).toBe(true)
  })

  it('accepts a private_key whose newlines were left as \\n escapes', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = JSON.stringify({
      ...SERVICE_ACCOUNT,
      private_key: SERVICE_ACCOUNT.private_key.replace(/\n/g, '\\n'),
    })
    respondWith(tokenResponse('ya29.minted-1'), readOk())

    await expect(readA1()).resolves.toEqual([['x']])
    const form = callAt(0).body as Record<string, string>
    expect(decodeJwt(form.assertion as string).signatureValid).toBe(true)
  })

  it('leaves kid out when the key file has no private_key_id', () => {
    const { private_key_id: _unused, ...withoutKid } = SERVICE_ACCOUNT
    const key = parseServiceAccountJson(JSON.stringify(withoutKid), 'test key')

    const jwt = decodeJwt(signServiceAccountJwt(key, 1_800_000_000))
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(jwt.claims).toEqual({
      iss: SERVICE_ACCOUNT.client_email,
      scope: GOOGLE_SHEETS_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    })
    expect(jwt.signatureValid).toBe(true)
  })

  describe('rejects an unusable key file without quoting it', () => {
    const cases: [string, string, RegExp][] = [
      ['not JSON', 'definitely-not-json', /is not service account key JSON/],
      ['a JSON array', '[1,2]', /is not service account key JSON/],
      [
        'an OAuth client file',
        JSON.stringify({ installed: { client_id: 'x', client_secret: 'y' } }),
        /holds an OAuth client file.*GOOGLE_SHEETS_CLIENT_ID/,
      ],
      [
        'another key type',
        JSON.stringify({ ...SERVICE_ACCOUNT, type: 'authorized_user' }),
        /is not a service account key/,
      ],
      [
        'a key without client_email',
        JSON.stringify({ ...SERVICE_ACCOUNT, client_email: undefined }),
        /missing client_email or private_key/,
      ],
      [
        'a key without private_key',
        JSON.stringify({ ...SERVICE_ACCOUNT, private_key: '' }),
        /missing client_email or private_key/,
      ],
      [
        'a broken PEM',
        JSON.stringify({
          ...SERVICE_ACCOUNT,
          private_key: '-----BEGIN ' + 'PRIVATE KEY-----\nAAAA\n',
        }),
        /private_key is not an RSA PEM private key/,
      ],
    ]

    it.each(cases)('%s', async (_label, raw, message) => {
      process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = raw

      const error = await rejectionOf(() => readA1())

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(message)
      expect((error as Error).message).toContain('GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON')
      expect((error as Error).message).not.toContain('PRIVATE KEY-----\n')
      expect((error as Error).message).not.toContain(raw)
      expect((error as Error).cause).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  it('rejects a non-RSA private key', () => {
    const ec = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })

    expect(() =>
      parseServiceAccountJson(
        JSON.stringify({ ...SERVICE_ACCOUNT, private_key: ec.privateKey }),
        'test key',
      ),
    ).toThrow(/test key private_key is not an RSA PEM private key/)
  })
})

describe('access token cache', () => {
  useSheetsTestEnv()

  it('reuses a minted token until shortly before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1', 3600), readOk(), readOk())
    const provider = createProvider()

    await readA1(provider)
    vi.setSystemTime(Date.now() + 3600_000 - TOKEN_EXPIRY_SKEW_MS - 1_000)
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, READ_LINE])
    expect(callAt(2).headers.get('authorization')).toBe('Bearer ya29.minted-1')
  })

  it('mints a new token once the cached one is within the expiry skew', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      tokenResponse('ya29.minted-1', 3600),
      readOk(),
      tokenResponse('ya29.minted-2', 3600),
      readOk(),
    )
    const provider = createProvider()

    await readA1(provider)
    vi.setSystemTime(Date.now() + 3600_000 - TOKEN_EXPIRY_SKEW_MS + 1_000)
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
    expect(callAt(3).headers.get('authorization')).toBe('Bearer ya29.minted-2')
  })

  it('shares the cache between providers with the same credential', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk(), readOk())

    await readA1(createProvider())
    await readA1(createProvider({ sanitizeFormulas: true }))

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, READ_LINE])
  })

  it('sends concurrent calls with one shared token request', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk(), readOk(), readOk())
    const provider = createProvider()

    await Promise.all([readA1(provider), readA1(provider), readA1(provider)])

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, READ_LINE, READ_LINE])
  })

  it('mints a separate token when the credential in the environment changes', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk(), tokenResponse('ya29.minted-2'), readOk())
    const provider = createProvider()

    await readA1(provider)
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = JSON.stringify({
      ...SERVICE_ACCOUNT,
      private_key_id: 'kid-rotated',
    })
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
    expect(callAt(3).headers.get('authorization')).toBe('Bearer ya29.minted-2')
  })

  it('clearAccessTokenCache forces a new token, even while a request is in flight', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk(), tokenResponse('ya29.minted-2'), readOk())
    const provider = createProvider()

    const first = readA1(provider)
    clearAccessTokenCache()
    await first
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
    expect(callAt(3).headers.get('authorization')).toBe('Bearer ya29.minted-2')
  })

  it('assumes a lifetime under one hour when the token response has no expires_in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      jsonResponse(200, { access_token: 'ya29.minted-1' }),
      readOk(),
      tokenResponse('ya29.minted-2'),
      readOk(),
    )
    const provider = createProvider()

    await readA1(provider)
    vi.setSystemTime(Date.now() + 3300_000 - TOKEN_EXPIRY_SKEW_MS + 1_000)
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
  })

  it('replaces a cached token Google rejects with 401 and resends the call once', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      tokenResponse('ya29.minted-1'),
      readOk(),
      googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
      tokenResponse('ya29.minted-2'),
      readOk(),
    )
    const provider = createProvider()

    await readA1(provider)
    await expect(readA1(provider)).resolves.toEqual([['x']])

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
    expect(callAt(2).headers.get('authorization')).toBe('Bearer ya29.minted-1')
    expect(callAt(4).headers.get('authorization')).toBe('Bearer ya29.minted-2')
  })

  it('throws after the resend is rejected too, without looping', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      tokenResponse('ya29.minted-1'),
      googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
      tokenResponse('ya29.minted-2'),
      googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
    )

    const error = await rejectionOf(() => readA1())

    expect(error).toBeInstanceOf(GoogleSheetsApiError)
    expect((error as GoogleSheetsApiError).status).toBe(401)
    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, TOKEN_LINE, READ_LINE])
  })
})

describe('OAuth refresh-token credentials', () => {
  useSheetsTestEnv()

  const setRefreshEnv = (): void => {
    process.env.GOOGLE_SHEETS_CLIENT_ID = 'client-id.apps.googleusercontent.com'
    process.env.GOOGLE_SHEETS_CLIENT_SECRET = 'GOCSPX-secret'
    process.env.GOOGLE_SHEETS_REFRESH_TOKEN = '1//refresh'
  }

  it('exchanges the refresh token and caches the access token', async () => {
    setRefreshEnv()
    respondWith(tokenResponse('ya29.user-1'), readOk(), readOk())
    const provider = createProvider()

    await readA1(provider)
    await readA1(provider)

    expect(callLines()).toEqual([TOKEN_LINE, READ_LINE, READ_LINE])
    expect(callAt(0).body).toEqual({
      grant_type: 'refresh_token',
      client_id: 'client-id.apps.googleusercontent.com',
      client_secret: 'GOCSPX-secret',
      refresh_token: '1//refresh',
    })
    expect(callAt(2).headers.get('authorization')).toBe('Bearer ya29.user-1')
  })

  it('takes the credentials from the oauth option over the environment', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.user-1'), readOk())

    await readA1(
      createProvider({
        oauth: { clientId: 'opt-client', clientSecret: 'opt-secret', refreshToken: 'opt-refresh' },
      }),
    )

    expect(callAt(0).body).toEqual({
      grant_type: 'refresh_token',
      client_id: 'opt-client',
      client_secret: 'opt-secret',
      refresh_token: 'opt-refresh',
    })
  })

  it('prefers the service account when both are configured in the environment', async () => {
    setRefreshEnv()
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk())

    await readA1()

    expect((callAt(0).body as Record<string, string>).grant_type).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    )
  })

  it.each([
    'GOOGLE_SHEETS_CLIENT_ID',
    'GOOGLE_SHEETS_CLIENT_SECRET',
    'GOOGLE_SHEETS_REFRESH_TOKEN',
  ])('names %s when only it is missing, as a tagged config error', async (key) => {
    setRefreshEnv()
    delete process.env[key]

    const error = (await rejectionOf(() => readA1())) as Error & Record<string, unknown>

    expect(error.message).toMatch(new RegExp(`^${key} is not set — Spreadsheets is disabled`))
    expect(error.statusCode).toBe(503)
    expect(error.errorKey).toBe('config.notConfigured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('explains a revoked refresh token', async () => {
    setRefreshEnv()
    respondWith(
      jsonResponse(400, {
        error: 'invalid_grant',
        error_description: 'Token has been expired or revoked.',
      }),
    )

    const error = (await rejectionOf(() => readA1())) as GoogleSheetsApiError

    expect(error).toBeInstanceOf(GoogleSheetsApiError)
    expect(error.message).toContain('Token has been expired or revoked.')
    expect(error.message).toContain('ask the user to grant access again')
    expect(error.message).not.toContain('GOCSPX-secret')
  })

  it('explains a client id and secret that do not match', async () => {
    setRefreshEnv()
    respondWith(jsonResponse(401, { error: 'invalid_client', error_description: 'Unauthorized' }))

    const error = (await rejectionOf(() => readA1())) as GoogleSheetsApiError

    expect(error.code).toBe('invalid_client')
    expect(error.message).toContain('Check GOOGLE_SHEETS_CLIENT_ID and GOOGLE_SHEETS_CLIENT_SECRET')
  })
})

describe('caller-supplied access tokens', () => {
  useSheetsTestEnv()

  it('sends a string accessToken as is, with no token request, over any configured credential', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(readOk())

    await readA1(createProvider({ accessToken: STATIC_TOKEN }))

    expect(callLines()).toEqual([READ_LINE])
    expect(callAt(0).headers.get('authorization')).toBe(`Bearer ${STATIC_TOKEN}`)
  })

  it('calls an accessToken function on every request', async () => {
    const accessToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('ya29.fn-1')
      .mockResolvedValueOnce('ya29.fn-2')
    respondWith(readOk(), readOk())
    const provider = createProvider({ accessToken })

    await readA1(provider)
    await readA1(provider)

    expect(accessToken).toHaveBeenCalledTimes(2)
    expect(callAt(0).headers.get('authorization')).toBe('Bearer ya29.fn-1')
    expect(callAt(1).headers.get('authorization')).toBe('Bearer ya29.fn-2')
  })

  it('does not resend after a 401, since the token cannot be refreshed', async () => {
    respondWith(
      googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
    )

    const error = (await rejectionOf(() =>
      readA1(createProvider({ accessToken: STATIC_TOKEN })),
    )) as GoogleSheetsApiError

    expect(error.status).toBe(401)
    expect(error.message).toContain('is never refreshed')
    expect(callLines()).toEqual([READ_LINE])
  })

  it.each([
    ['an empty string', ''],
    ['a value with a newline', 'ya29.a\nX-Injected: 1'],
    ['a non-string', 42],
  ])('rejects an accessToken function returning %s before sending', async (_label, value) => {
    const provider = createProvider({ accessToken: () => value as string })

    await expect(readA1(provider)).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('no credentials', () => {
  useSheetsTestEnv()

  it('throws a tagged config error naming GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON, with no request', async () => {
    const error = (await rejectionOf(() => readA1())) as Error & Record<string, unknown>

    expect(error.message).toMatch(
      /^GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON is not set — Spreadsheets is disabled\./,
    )
    expect(error.message).toContain('client_email')
    expect(error.message).toContain(
      'https://developers.google.com/identity/protocols/oauth2/service-account',
    )
    expect(error.statusCode).toBe(503)
    expect(error.errorKey).toBe('config.notConfigured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the environment on each call, not when the provider is created', async () => {
    const provider = createProvider()
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(tokenResponse('ya29.minted-1'), readOk())

    await expect(readA1(provider)).resolves.toEqual([['x']])
  })
})

describe('token endpoint failures', () => {
  useSheetsTestEnv()

  it('throws GoogleSheetsApiError for a refused service account and reports the class', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      jsonResponse(400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }),
    )

    const error = (await rejectionOf(() => readA1())) as GoogleSheetsApiError

    expect(error).toBeInstanceOf(GoogleSheetsApiError)
    expect(error.status).toBe(400)
    expect(error.code).toBe('invalid_grant')
    expect(error.operation).toBe('readRange')
    expect(error.message).toContain('Invalid JWT Signature.')
    expect(error.message).toContain('Check that this key still exists on the service account')
    expect(error).not.toHaveProperty('statusCode')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'spreadsheets-google-sheets',
      operation: 'readRange',
      error: { name: 'GoogleSheetsTokenHttp400' },
      detail: 'invalid_grant',
    })
    expect(callLines()).toEqual([TOKEN_LINE])
  })

  it('throws for a success response without access_token, without attaching the body', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(jsonResponse(200, { token_type: 'Bearer', id_token: 'secret-ish' }))

    const error = (await rejectionOf(() => readA1())) as GoogleSheetsApiError

    expect(error.message).toMatch(/has no access_token/)
    expect(error.body).toBeUndefined()
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'GoogleSheetsTokenInvalidResponse' } }),
    )
  })

  it('reports a network failure at the token endpoint as GoogleSheetsTokenNetworkError', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)

    const error = (await rejectionOf(() => readA1())) as GoogleSheetsApiError

    expect(error.message).toBe(
      'Google OAuth token request readRange failed before a response arrived',
    )
    expect(error.cause).toBe(cause)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'GoogleSheetsTokenNetworkError' } }),
    )
  })

  it('does not cache a failed exchange: the next call asks again', async () => {
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON = SERVICE_ACCOUNT_JSON
    respondWith(
      jsonResponse(503, { error: 'temporarily_unavailable' }),
      tokenResponse('ya29.minted-1'),
      readOk(),
    )
    const provider = createProvider()

    await expect(readA1(provider)).rejects.toBeInstanceOf(GoogleSheetsApiError)
    await expect(readA1(provider)).resolves.toEqual([['x']])

    expect(callLines()).toEqual([TOKEN_LINE, TOKEN_LINE, READ_LINE])
  })
})
