/**
 * Shared test helpers: a recorded global `fetch` mock, a real RSA service
 * account key, and Google response builders.
 *
 * @module
 */

import { generateKeyPairSync, verify } from 'node:crypto'

import { afterEach, beforeEach, expect, vi } from 'vitest'

import { clearAccessTokenCache } from '../auth.js'

/** The mocked global `fetch` (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** A spreadsheet id in Google's format. */
export const SPREADSHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'

/** A caller-supplied access token. */
export const STATIC_TOKEN = 'ya29.static-test-token'

/** A real RSA key pair, so signatures are checked with the public key. */
const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

/** The service account's public key, to verify JWT signatures. */
export const PUBLIC_KEY_PEM = keyPair.publicKey

/** A service account key file, as Google's console downloads it. */
export const SERVICE_ACCOUNT = {
  type: 'service_account',
  project_id: 'molecule-test',
  private_key_id: 'kid-0123456789abcdef',
  private_key: keyPair.privateKey,
  client_email: 'sheets@molecule-test.iam.gserviceaccount.com',
  client_id: '100000000000000000001',
  token_uri: 'https://oauth2.googleapis.com/token',
}

/** The key file contents, as set in GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON. */
export const SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT)

/** Every environment variable the bond reads. */
const BOND_ENV_KEYS = [
  'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON',
  'GOOGLE_SHEETS_CLIENT_ID',
  'GOOGLE_SHEETS_CLIENT_SECRET',
  'GOOGLE_SHEETS_REFRESH_TOKEN',
  'GOOGLE_SHEETS_BASE_URL',
]

/**
 * Restores a clean environment (no bond variables set), a fresh fetch mock
 * and an empty token cache around every test of the calling `describe`.
 */
export const useSheetsTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    for (const key of BOND_ENV_KEYS) delete process.env[key]
    clearAccessTokenCache()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a JSON response, or one with no body.
 * @param status - HTTP status.
 * @param body - JSON body; omitted for an empty body.
 * @returns The response.
 */
export const jsonResponse = (status: number, body?: unknown): Response =>
  body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })

/**
 * Builds Google's error body (AIP-193).
 * @param status - HTTP status.
 * @param code - Google's status name (e.g. `PERMISSION_DENIED`).
 * @param message - Google's message.
 * @param reason - The ErrorInfo reason, if any.
 * @returns The error response.
 */
export const googleError = (
  status: number,
  code: string,
  message: string,
  reason?: string,
): Response =>
  jsonResponse(status, {
    error: {
      code: status,
      message,
      status: code,
      ...(reason
        ? {
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason,
                domain: 'googleapis.com',
              },
            ],
          }
        : {}),
    },
  })

/**
 * Builds the token endpoint's success body.
 * @param token - The access token.
 * @param expiresIn - Its lifetime in seconds.
 * @returns The response.
 */
export const tokenResponse = (token: string, expiresIn = 3599): Response =>
  jsonResponse(200, { access_token: token, expires_in: expiresIn, token_type: 'Bearer' })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/** One fetch call, decoded. */
export interface RecordedCall {
  /** HTTP method. */
  method: string
  /** The full URL. */
  url: URL
  /** The URL path (still percent-encoded). */
  path: string
  /** The query parameters. */
  query: Record<string, string>
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body, the form fields of a form body, or `undefined`. */
  body: unknown
  /** The raw init. */
  init: RequestInit
}

/**
 * Decodes every fetch call made so far.
 * @returns The calls, in order.
 */
export const recordedCalls = (): RecordedCall[] =>
  mockFetch.mock.calls.map(([input, init = {}]) => {
    const url = new URL(String(input))
    const headers = new Headers(init.headers)
    const raw = typeof init.body === 'string' ? init.body : undefined
    const isForm = headers.get('content-type') === 'application/x-www-form-urlencoded'
    return {
      method: init.method ?? 'GET',
      url,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      body:
        raw === undefined
          ? undefined
          : isForm
            ? Object.fromEntries(new URLSearchParams(raw))
            : JSON.parse(raw),
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'GET /v4/spreadsheets/…'`.
 * @returns One line per call.
 */
export const callLines = (): string[] =>
  recordedCalls().map((call) => `${call.method} ${call.url.host}${call.path}`)

/**
 * Returns the n-th decoded call, failing the test when it does not exist.
 * @param index - The call index.
 * @returns The call.
 */
export const callAt = (index: number): RecordedCall => {
  const call = recordedCalls()[index]
  expect(call, `fetch call #${index}`).toBeDefined()
  return call as RecordedCall
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject or throw.
 * @returns The thrown value.
 */
export const rejectionOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw, but it returned')
}

/**
 * Splits a compact JWT and checks its RS256 signature with the test key.
 * @param jwt - The compact JWT.
 * @returns The decoded header and claims, and whether the signature verifies.
 */
export const decodeJwt = (
  jwt: string,
): {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  signatureValid: boolean
} => {
  const [header = '', claims = '', signature = ''] = jwt.split('.')
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')),
    signatureValid: verify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      PUBLIC_KEY_PEM,
      Buffer.from(signature, 'base64url'),
    ),
  }
}
