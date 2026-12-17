/**
 * Tests for the Sheets HTTP client: URLs, headers, path encoding, error
 * mapping, fix hints and telemetry.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createTokenSource } from '../auth.js'
import { rangeSegment, resolveBaseUrl, spreadsheetPath } from '../client.js'
import {
  GOOGLE_SHEETS_DEFAULT_BASE_URL,
  GOOGLE_SHEETS_TIMEOUT_MS,
  GoogleSheetsApiError,
  sheetsRequest,
} from '../index.js'
import {
  callAt,
  googleError,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  SPREADSHEET_ID,
  STATIC_TOKEN,
  useSheetsTestEnv,
} from './helpers.js'

const tokens = createTokenSource({ accessToken: STATIC_TOKEN })

/** Sends a GET for the spreadsheet through the client. */
const getSpreadsheet = (): Promise<unknown> =>
  sheetsRequest(
    { operation: 'getMetadata', method: 'GET', path: `/spreadsheets/${SPREADSHEET_ID}` },
    tokens,
  )

describe('sheetsRequest', () => {
  useSheetsTestEnv()

  describe('request', () => {
    it('sends the bearer token, refuses redirects and sets a timeout signal', async () => {
      respondWith(jsonResponse(200, { spreadsheetId: SPREADSHEET_ID }))

      await expect(getSpreadsheet()).resolves.toEqual({
        status: 200,
        ok: true,
        text: JSON.stringify({ spreadsheetId: SPREADSHEET_ID }),
        body: { spreadsheetId: SPREADSHEET_ID },
      })

      const call = callAt(0)
      expect(call.url.href).toBe(`${GOOGLE_SHEETS_DEFAULT_BASE_URL}/spreadsheets/${SPREADSHEET_ID}`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${STATIC_TOKEN}`)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.headers.has('content-type')).toBe(false)
      expect(call.init.body).toBeUndefined()
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with a JSON content type', async () => {
      respondWith(jsonResponse(200, {}))

      await sheetsRequest(
        {
          operation: 'clearRange',
          method: 'POST',
          path: '/spreadsheets/x/values/A1:clear',
          body: {},
        },
        tokens,
      )

      expect(callAt(0).headers.get('content-type')).toBe('application/json')
      expect(callAt(0).init.body).toBe('{}')
    })

    it('encodes query parameters', async () => {
      respondWith(jsonResponse(200, {}))

      await sheetsRequest(
        {
          operation: 'getMetadata',
          method: 'GET',
          path: '/spreadsheets/x',
          query: { fields: 'sheets.properties(sheetId,title)', q: 'a&b=c' },
        },
        tokens,
      )

      expect(callAt(0).query).toEqual({ fields: 'sheets.properties(sheetId,title)', q: 'a&b=c' })
    })
  })

  describe('GOOGLE_SHEETS_BASE_URL', () => {
    it('replaces the base URL, read on each call, trimming a trailing slash', async () => {
      respondWith(jsonResponse(200, {}), jsonResponse(200, {}))

      process.env.GOOGLE_SHEETS_BASE_URL = 'https://sheets-proxy.example.com/google/v4/'
      await getSpreadsheet()
      delete process.env.GOOGLE_SHEETS_BASE_URL
      await getSpreadsheet()

      expect(callAt(0).url.href).toBe(
        `https://sheets-proxy.example.com/google/v4/spreadsheets/${SPREADSHEET_ID}`,
      )
      expect(callAt(1).url.href).toBe(
        `${GOOGLE_SHEETS_DEFAULT_BASE_URL}/spreadsheets/${SPREADSHEET_ID}`,
      )
    })

    it.each(['http://localhost:4010/v4', 'http://127.0.0.1:4010', 'http://[::1]:4010/v4'])(
      'allows plain http for the loopback test double %s',
      (base) => {
        process.env.GOOGLE_SHEETS_BASE_URL = base
        expect(resolveBaseUrl()).toBe(base.replace(/\/+$/, ''))
      },
    )

    it.each([
      ['plain http to a remote host', 'http://sheets-proxy.example.com/v4'],
      ['another scheme', 'ftp://sheets.example.com/v4'],
      ['not a URL', 'sheets.googleapis.com/v4'],
      ['a query', 'https://sheets.googleapis.com/v4?key=1'],
      ['credentials', 'https://' + 'user:pass' + '@sheets.googleapis.com/v4'],
    ])('refuses %s before any token or request', async (_label, base) => {
      process.env.GOOGLE_SHEETS_BASE_URL = base
      const getToken = vi.fn()

      const error = await rejectionOf(() =>
        sheetsRequest(
          { operation: 'getMetadata', method: 'GET', path: '/spreadsheets/x' },
          { getToken },
        ),
      )

      expect((error as Error).message).toMatch(/^GOOGLE_SHEETS_BASE_URL must be an https:\/\/ URL/)
      expect(getToken).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('errors', () => {
    it('maps a Google error body to GoogleSheetsApiError and reports the class', async () => {
      respondWith(
        googleError(
          429,
          'RESOURCE_EXHAUSTED',
          'Quota exceeded for quota metric',
          'RATE_LIMIT_EXCEEDED',
        ),
      )

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error).toBeInstanceOf(GoogleSheetsApiError)
      expect(error.name).toBe('GoogleSheetsApiError')
      expect(error.status).toBe(429)
      expect(error.code).toBe('RESOURCE_EXHAUSTED')
      expect(error.reason).toBe('RATE_LIMIT_EXCEEDED')
      expect(error.operation).toBe('getMetadata')
      expect(error.message).toBe(
        'Google Sheets API error 429 (RESOURCE_EXHAUSTED) during getMetadata: Quota exceeded for quota metric. Rate limited: back off and retry later.',
      )
      expect(error.body).toMatchObject({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'spreadsheets-google-sheets',
        operation: 'getMetadata',
        error: { name: 'GoogleSheetsHttp429' },
        detail: 'RESOURCE_EXHAUSTED RATE_LIMIT_EXCEEDED',
      })
    })

    it('is NOT tagged with statusCode or errorKey, so the API answers a generic 500', async () => {
      respondWith(googleError(404, 'NOT_FOUND', 'Requested entity was not found.'))

      const error = await rejectionOf(getSpreadsheet)

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it.each([
      [
        'a disabled API',
        googleError(
          403,
          'PERMISSION_DENIED',
          'Google Sheets API has not been used in project 1 before or it is disabled.',
          'SERVICE_DISABLED',
        ),
        'Enable the Google Sheets API in the Google Cloud project',
      ],
      [
        'a token without the spreadsheets scope',
        googleError(
          403,
          'PERMISSION_DENIED',
          'Request had insufficient authentication scopes.',
          'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
        ),
        'lacks the https://www.googleapis.com/auth/spreadsheets scope',
      ],
      [
        'a spreadsheet not shared with the caller',
        googleError(403, 'PERMISSION_DENIED', 'The caller does not have permission'),
        "Share the spreadsheet with the service account's client_email",
      ],
      [
        'an unknown spreadsheet',
        googleError(404, 'NOT_FOUND', 'Requested entity was not found.'),
        "the part of the spreadsheet's URL between /d/ and /edit",
      ],
      [
        'an unparsable range',
        googleError(400, 'INVALID_ARGUMENT', 'Unable to parse range: Sales Q1!A1:B2'),
        "Build the range with a1Range(sheetTitle, 'A1:C10')",
      ],
      [
        'a rejected token',
        googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.'),
        'The access token was rejected',
      ],
    ])('names the fix for %s', async (_label, response, hint) => {
      respondWith(response)

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error.message).toContain(hint)
    })

    it('adds no hint to other errors', async () => {
      respondWith(googleError(400, 'INVALID_ARGUMENT', 'Invalid values[0][0]: struct_value'))

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error.message).toBe(
        'Google Sheets API error 400 (INVALID_ARGUMENT) during getMetadata: Invalid values[0][0]: struct_value.',
      )
      expect(error.reason).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ detail: 'INVALID_ARGUMENT' }),
      )
    })

    it('keeps the start of a non-JSON error body', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error.message).toBe('Google Sheets API error 502 during getMetadata.')
      expect(error.code).toBeUndefined()
      expect(error.body).toBe('<html>502 Bad Gateway</html>')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'spreadsheets-google-sheets',
        operation: 'getMetadata',
        error: { name: 'GoogleSheetsHttp502' },
      })
    })

    it('reports a network failure with its cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error.message).toBe('Google Sheets getMetadata failed before a response arrived')
      expect(error.status).toBeUndefined()
      expect(error.cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GoogleSheetsNetworkError' } }),
      )
    })

    it('reports a timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = (await rejectionOf(getSpreadsheet)) as GoogleSheetsApiError

      expect(error.message).toBe(
        `Google Sheets getMetadata timed out after ${GOOGLE_SHEETS_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GoogleSheetsTimeout' } }),
      )
    })
  })
})

describe('spreadsheetPath', () => {
  it('accepts a spreadsheet id', () => {
    expect(spreadsheetPath(SPREADSHEET_ID)).toBe(`/spreadsheets/${SPREADSHEET_ID}`)
  })

  it('rejects the spreadsheet URL and names the id to pass instead', () => {
    expect(() =>
      spreadsheetPath(`https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=0`),
    ).toThrow(`spreadsheetId must be the id, not the spreadsheet's URL: pass '${SPREADSHEET_ID}'`)
  })

  it.each([
    ['empty', ''],
    ['a dot segment', '..'],
    ['a path', 'abc/def'],
    ['a query', 'abc?x=1'],
    ['spaces', 'my sheet'],
    ['a non-string', 42],
  ])('rejects %s with a TypeError explaining the id', (_label, id) => {
    expect(() => spreadsheetPath(id)).toThrow(TypeError)
    expect(() => spreadsheetPath(id)).toThrow(/between \/d\/ and \/edit/)
  })
})

describe('rangeSegment', () => {
  it('percent-encodes the range as one path segment', () => {
    expect(rangeSegment("'Sales Q1'!A1:C10")).toBe("'Sales%20Q1'!A1%3AC10")
    expect(rangeSegment("'a/b?c#d'!A1")).toBe("'a%2Fb%3Fc%23d'!A1")
    expect(rangeSegment("'100%'!A1")).toBe("'100%25'!A1")
  })

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['a dot segment', '.'],
    ['a double-dot segment', '..'],
    ['a non-string', undefined],
  ])('rejects %s', (_label, range) => {
    expect(() => rangeSegment(range)).toThrow(/range must be an A1 range/)
  })

  it('rejects text with an unpaired surrogate', () => {
    const unpaired = `'${String.fromCharCode(0xd800)}'!A1`
    expect(() => rangeSegment(unpaired)).toThrow(/unpaired surrogate/)
  })
})
