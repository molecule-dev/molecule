/**
 * Tests for the shared helpers: JSON narrowing, error-event mapping,
 * `retry-after` parsing, the retry wait and header-value checking.
 *
 * @module
 */

import { getEventListeners } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { OpenRouterApiError } from '../errors.js'
import {
  apiErrorEvent,
  httpErrorEvent,
  isHeaderSafe,
  isRecord,
  parseRetryAfterSeconds,
  streamErrorEvent,
  waitForRetry,
} from '../utilities.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('isRecord', () => {
  it('accepts JSON objects only', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord('text')).toBe(false)
    expect(isRecord(1)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
  })
})

describe('error events', () => {
  it('apiErrorEvent is the generic retryable error', () => {
    expect(apiErrorEvent()).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('streamErrorEvent tells overload and rate limits apart', () => {
    expect(streamErrorEvent('502 Provider returned error: overloaded')).toMatchObject({
      message: 'AI service is temporarily overloaded. Please try again in a moment.',
    })
    expect(streamErrorEvent('429 Rate limit exceeded')).toMatchObject({
      message: 'AI rate limit exceeded. Please try again shortly.',
    })
    expect(streamErrorEvent('server_error something broke')).toMatchObject({
      message: 'AI service error. Please try again.',
    })
  })

  it('httpErrorEvent never repeats OpenRouter text', () => {
    const event = httpErrorEvent(
      new OpenRouterApiError(402, { code: 402, message: 'Balance $0.01 on account acme' }, ''),
    )
    expect(event).toEqual({
      type: 'error',
      message: 'AI service is unavailable right now. Please try again later.',
      errorKey: 'ai.error.apiError',
    })
    expect(JSON.stringify(event)).not.toContain('acme')
  })
})

describe('parseRetryAfterSeconds', () => {
  it('reads delta-seconds, including decimals', () => {
    expect(parseRetryAfterSeconds('5')).toBe(5)
    expect(parseRetryAfterSeconds(' 1.5 ')).toBe(1.5)
    expect(parseRetryAfterSeconds('0')).toBe(0)
  })

  it('reads an HTTP-date relative to now, never negative', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    expect(parseRetryAfterSeconds('Thu, 17 Dec 2026 12:00:30 GMT', now)).toBe(30)
    expect(parseRetryAfterSeconds('Thu, 17 Dec 2026 11:00:00 GMT', now)).toBe(0)
  })

  it('returns undefined for a missing, negative or unreadable header', () => {
    expect(parseRetryAfterSeconds(null)).toBeUndefined()
    expect(parseRetryAfterSeconds('')).toBeUndefined()
    expect(parseRetryAfterSeconds('-3')).toBeUndefined()
    expect(parseRetryAfterSeconds('soon')).toBeUndefined()
  })
})

describe('waitForRetry', () => {
  it('resolves after the delay and removes its abort listener', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let done = false
    const pending = waitForRetry(1000, controller.signal).then(() => {
      done = true
    })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(done).toBe(true)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('resolves at once when the signal aborts during the wait', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const pending = waitForRetry(60_000, controller.signal)
    controller.abort()
    await expect(pending).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resolves at once for a signal that aborted before the wait began', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    controller.abort()
    await expect(waitForRetry(60_000, controller.signal)).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits without a signal', async () => {
    vi.useFakeTimers()
    const pending = waitForRetry(10, undefined)
    await vi.advanceTimersByTimeAsync(10)
    await expect(pending).resolves.toBeUndefined()
  })
})

describe('isHeaderSafe', () => {
  it('accepts printable ASCII and Latin-1', () => {
    expect(isHeaderSafe('My App')).toBe(true)
    expect(isHeaderSafe('https://example.com/path?q=1')).toBe(true)
    expect(isHeaderSafe(`Caf${String.fromCodePoint(0xe9)}`)).toBe(true)
  })

  it('refuses line breaks, control characters and anything beyond Latin-1', () => {
    expect(isHeaderSafe('a\nb')).toBe(false)
    expect(isHeaderSafe('a\rb')).toBe(false)
    expect(isHeaderSafe(`a${String.fromCodePoint(0)}b`)).toBe(false)
    expect(isHeaderSafe(String.fromCodePoint(0x4e2d))).toBe(false)
    expect(isHeaderSafe(String.fromCodePoint(0x1f680))).toBe(false)
  })
})
