/**
 * Unit tests for the AssemblyAI HTTP helpers: configuration resolution,
 * retry delays, JSON parsing.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ASSEMBLYAI_DEFAULT_BASE_URL,
  ASSEMBLYAI_DEFAULT_MAX_RETRIES,
  ASSEMBLYAI_DEFAULT_TIMEOUT_MS,
} from '../constants.js'
import { openCall, parseJson, resolveApiKey, resolveBaseUrl, retryDelayMs } from '../http.js'

describe('AssemblyAI HTTP helpers', () => {
  beforeEach(() => {
    vi.stubEnv('ASSEMBLYAI_API_KEY', '')
    vi.stubEnv('ASSEMBLYAI_BASE_URL', '')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  describe('resolveApiKey()', () => {
    it('prefers config, then the environment', () => {
      vi.stubEnv('ASSEMBLYAI_API_KEY', 'env-key')
      expect(resolveApiKey({ apiKey: 'config-key' })).toBe('config-key')
      expect(resolveApiKey({})).toBe('env-key')
    })

    it('throws config.notConfigured when neither is set', () => {
      expect(() => resolveApiKey({})).toThrow(/ASSEMBLYAI_API_KEY is not set/)
    })
  })

  describe('resolveBaseUrl()', () => {
    it('defaults to the v2 API', () => {
      expect(resolveBaseUrl({})).toBe(ASSEMBLYAI_DEFAULT_BASE_URL)
      expect(ASSEMBLYAI_DEFAULT_BASE_URL).toBe('https://api.assemblyai.com/v2')
    })

    it('trims whitespace and trailing slashes', () => {
      vi.stubEnv('ASSEMBLYAI_BASE_URL', '  https://api.eu.assemblyai.com/v2//  ')
      expect(resolveBaseUrl({})).toBe('https://api.eu.assemblyai.com/v2')
    })

    it('names the bad value in its error', () => {
      expect(() => resolveBaseUrl({ baseUrl: 'api.assemblyai.com' })).toThrow(
        "AssemblyAI base URL 'api.assemblyai.com' is not an absolute URL",
      )
      expect(() => resolveBaseUrl({ baseUrl: 'ws://api.assemblyai.com' })).toThrow(
        'must use http or https',
      )
    })
  })

  describe('openCall()', () => {
    it('starts the deadline at call time with the default timeout and retries', () => {
      vi.useFakeTimers({ now: 1_000_000 })
      vi.stubEnv('ASSEMBLYAI_API_KEY', 'env-key')

      const call = openCall({})

      expect(call).toMatchObject({
        apiKey: 'env-key',
        baseUrl: ASSEMBLYAI_DEFAULT_BASE_URL,
        deadline: 1_000_000 + ASSEMBLYAI_DEFAULT_TIMEOUT_MS,
        maxRetries: ASSEMBLYAI_DEFAULT_MAX_RETRIES,
      })
      expect(call.signal).toBeInstanceOf(AbortSignal)
      expect(call.signal.aborted).toBe(false)
    })

    it('honors timeoutMs and maxRetries', () => {
      vi.useFakeTimers({ now: 5_000 })

      expect(openCall({ apiKey: 'k', timeoutMs: 1_234, maxRetries: 0 })).toMatchObject({
        deadline: 6_234,
        maxRetries: 0,
      })
    })
  })

  describe('retryDelayMs()', () => {
    it('uses Retry-After seconds, capped at 30 s', () => {
      expect(retryDelayMs('0', 0)).toBe(0)
      expect(retryDelayMs('2', 3)).toBe(2_000)
      expect(retryDelayMs('120', 0)).toBe(30_000)
    })

    it('uses a Retry-After HTTP date relative to now', () => {
      const now = Date.parse('2026-12-17T12:00:00Z')
      expect(retryDelayMs('Thu, 17 Dec 2026 12:00:05 GMT', 0, now)).toBe(5_000)
      expect(retryDelayMs('Thu, 17 Dec 2026 11:59:00 GMT', 0, now)).toBe(0)
    })

    it('falls back to exponential backoff for a missing, negative or garbled header', () => {
      expect(retryDelayMs(null, 0)).toBe(1_000)
      expect(retryDelayMs(null, 2)).toBe(4_000)
      expect(retryDelayMs('-4', 1)).toBe(2_000)
      expect(retryDelayMs('soon', 0)).toBe(1_000)
      expect(retryDelayMs(null, 10)).toBe(30_000)
    })
  })

  describe('parseJson()', () => {
    it('parses JSON and tolerates empty or non-JSON bodies', () => {
      expect(parseJson('{"a":1}')).toEqual({ a: 1 })
      expect(parseJson('')).toBeUndefined()
      expect(parseJson('<html>')).toBeUndefined()
    })
  })
})
