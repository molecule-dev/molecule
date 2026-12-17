import { afterEach, describe, expect, it, vi } from 'vitest'

import { isRetryableStatus, resolveBaseUrl, retryAfterMs } from '../transport.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isRetryableStatus', () => {
  it.each([408, 410, 429, 460, 500, 502, 503, 504, 599])('retries %i', (status) => {
    expect(isRetryableStatus(status)).toBe(true)
  })

  it.each([400, 401, 403, 404, 413, 422, 501, 505, 511, 600])('does not retry %i', (status) => {
    expect(isRetryableStatus(status)).toBe(false)
  })
})

describe('retryAfterMs', () => {
  it('reads delay seconds', () => {
    expect(retryAfterMs('3')).toBe(3_000)
    expect(retryAfterMs(' 0 ')).toBe(0)
  })

  it('reads an HTTP date relative to now, never negative', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    expect(retryAfterMs('Thu, 17 Dec 2026 12:00:05 GMT', now)).toBe(5_000)
    expect(retryAfterMs('Thu, 17 Dec 2026 11:00:00 GMT', now)).toBe(0)
  })

  it('ignores a missing or unparseable header', () => {
    expect(retryAfterMs(null)).toBeUndefined()
    expect(retryAfterMs('')).toBeUndefined()
    expect(retryAfterMs('soon')).toBeUndefined()
    expect(retryAfterMs('-5')).toBeUndefined()
    // Date.parse alone reads these as dates in 2001 (an immediate retry).
    expect(retryAfterMs('3.5')).toBeUndefined()
    expect(retryAfterMs('2026-12-17')).toBeUndefined()
  })
})

describe('resolveBaseUrl', () => {
  it('defaults to the US endpoint', () => {
    vi.stubEnv('SEGMENT_BASE_URL', '')
    expect(resolveBaseUrl()).toBe('https://api.segment.io/v1')
  })

  it('uses SEGMENT_BASE_URL and trims trailing slashes', () => {
    vi.stubEnv('SEGMENT_BASE_URL', 'https://events.eu1.segmentapis.com/v1//')
    expect(resolveBaseUrl()).toBe('https://events.eu1.segmentapis.com/v1')
  })

  it('prefers an explicit override', () => {
    vi.stubEnv('SEGMENT_BASE_URL', 'https://env.example.com/v1')
    expect(resolveBaseUrl('https://override.example.com/v1/')).toBe(
      'https://override.example.com/v1',
    )
  })
})
