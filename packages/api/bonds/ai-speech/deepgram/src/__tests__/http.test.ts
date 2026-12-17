/**
 * Tests for the HTTP helpers: retry delays and lazy configuration.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveApiKey, resolveBaseUrl, retryDelayMs } from '../http.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const saved = { key: process.env.DEEPGRAM_API_KEY, base: process.env.DEEPGRAM_BASE_URL }

beforeEach(() => {
  vi.resetAllMocks()
  delete process.env.DEEPGRAM_API_KEY
  delete process.env.DEEPGRAM_BASE_URL
})

afterEach(() => {
  if (saved.key === undefined) delete process.env.DEEPGRAM_API_KEY
  else process.env.DEEPGRAM_API_KEY = saved.key
  if (saved.base === undefined) delete process.env.DEEPGRAM_BASE_URL
  else process.env.DEEPGRAM_BASE_URL = saved.base
})

describe('retryDelayMs()', () => {
  const now = Date.parse('2026-12-17T12:00:00Z')

  it('honors Retry-After seconds, capped at 30 s', () => {
    expect(retryDelayMs('3', 0, now)).toBe(3000)
    expect(retryDelayMs('0', 2, now)).toBe(0)
    expect(retryDelayMs('120', 0, now)).toBe(30_000)
  })

  it('honors a Retry-After HTTP date, never negative', () => {
    expect(retryDelayMs('Thu, 17 Dec 2026 12:00:05 GMT', 0, now)).toBe(5000)
    expect(retryDelayMs('Thu, 17 Dec 2026 11:00:00 GMT', 0, now)).toBe(0)
  })

  it('backs off exponentially without a usable header', () => {
    expect(retryDelayMs(null, 0, now)).toBe(1000)
    expect(retryDelayMs('soon', 1, now)).toBe(2000)
    expect(retryDelayMs('-4', 2, now)).toBe(4000)
    expect(retryDelayMs(null, 10, now)).toBe(30_000)
  })
})

describe('resolveApiKey()', () => {
  it('prefers config, then the env var', () => {
    process.env.DEEPGRAM_API_KEY = 'env-key'

    expect(resolveApiKey({ apiKey: 'config-key' })).toBe('config-key')
    expect(resolveApiKey({ apiKey: '' })).toBe('env-key')
  })

  it('throws the tagged config error when neither is set', () => {
    expect(() => resolveApiKey({})).toThrow(/DEEPGRAM_API_KEY is not set/)
  })
})

describe('resolveBaseUrl()', () => {
  it('defaults to the public API with its version path', () => {
    expect(resolveBaseUrl({})).toBe('https://api.deepgram.com/v1')
  })

  it('trims whitespace and trailing slashes', () => {
    process.env.DEEPGRAM_BASE_URL = '  https://dg.internal:8080/v1//  '

    expect(resolveBaseUrl({})).toBe('https://dg.internal:8080/v1')
  })

  it('names the bad value', () => {
    expect(() => resolveBaseUrl({ baseUrl: 'api.deepgram.com/v1' })).toThrow(
      /'api\.deepgram\.com\/v1' is not an absolute URL/,
    )
  })
})
