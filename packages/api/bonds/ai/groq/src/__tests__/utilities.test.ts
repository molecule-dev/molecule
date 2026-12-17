/**
 * Tests for the Groq bond's shared helpers.
 *
 * @module
 */

import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GroqApiError } from '../errors.js'
import {
  apiErrorEvent,
  httpErrorEvent,
  isRecord,
  parseRetryAfterSeconds,
  streamErrorEvent,
  waitForRetry,
} from '../utilities.js'

beforeEach(() => {
  vi.resetAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('isRecord', () => {
  it.each([
    [{}, true],
    [{ a: 1 }, true],
    [[], true],
    [null, false],
    [undefined, false],
    ['text', false],
    [42, false],
  ])('isRecord(%j) is %s', (value, expected) => {
    expect(isRecord(value)).toBe(expected)
  })
})

describe('apiErrorEvent', () => {
  it('is the generic, retryable error event', () => {
    expect(apiErrorEvent()).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })
})

describe('streamErrorEvent', () => {
  it.each([
    ['capacity_exceeded flex tier is at capacity', /temporarily overloaded/],
    ['service_unavailable try later', /temporarily overloaded/],
    ['server overloaded', /temporarily overloaded/],
    ['rate_limit_exceeded Rate limit reached', /rate limit exceeded/i],
    ['quota exhausted', /rate limit exceeded/i],
    ['internal_server_error something broke', /AI service error/],
    [' ', /AI service error/],
  ])('maps %j', (detail, expected) => {
    const event = streamErrorEvent(detail)
    expect(event).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
    expect(event.type === 'error' && event.message).toMatch(expected)
  })
})

describe('httpErrorEvent', () => {
  /**
   * The client message for a rejected response.
   *
   * @param status - HTTP status.
   * @param message - Groq's error message.
   * @param code - Groq's error code.
   * @returns The message a client would see.
   */
  const messageFor = (status: number, message = 'upstream detail', code?: string): string => {
    const event = httpErrorEvent(new GroqApiError(status, { message, code }, ''))
    expect(event).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
    return event.type === 'error' ? event.message : ''
  }

  it.each([
    [429, 'AI rate limit exceeded. Please try again shortly.'],
    [401, 'AI service configuration error.'],
    [403, 'AI service configuration error.'],
    [413, "Conversation too long for the model's context window."],
    [400, 'AI request was invalid — check the model and request parameters.'],
    [404, 'AI request was invalid — check the model and request parameters.'],
    [422, 'AI request was invalid — check the model and request parameters.'],
    [498, 'AI service is temporarily overloaded. Please try again in a moment.'],
    [502, 'AI service is temporarily overloaded. Please try again in a moment.'],
    [503, 'AI service is temporarily overloaded. Please try again in a moment.'],
    [500, 'AI service error. Please try again.'],
    [424, 'AI service error. Please try again.'],
  ])('maps HTTP %i', (status, expected) => {
    expect(messageFor(status)).toBe(expected)
  })

  it.each([
    ['Please reduce the length of the messages or completion.', undefined],
    ['anything', 'context_length_exceeded'],
    ["This model's maximum context length is 131072 tokens.", undefined],
  ])('maps a 400 about the context window (%j, %j)', (message, code) => {
    expect(messageFor(400, message, code)).toBe(
      "Conversation too long for the model's context window.",
    )
  })

  it("never repeats Groq's own message", () => {
    const upstream = 'Rate limit reached for model in organization org_01abc on tokens per minute'
    for (const status of [400, 401, 404, 429, 500, 503]) {
      expect(messageFor(status, upstream)).not.toContain('org_01abc')
    }
  })

  it('maps a response whose body carried no error object', () => {
    const event = httpErrorEvent(new GroqApiError(400, undefined, '<html>'))
    expect(event).toMatchObject({
      message: 'AI request was invalid — check the model and request parameters.',
    })
  })
})

describe('parseRetryAfterSeconds', () => {
  it.each([
    ['2', 2],
    ['0', 0],
    [' 7.5 ', 7.5],
    ['3600', 3600],
  ])('reads delta-seconds %j', (header, expected) => {
    expect(parseRetryAfterSeconds(header)).toBe(expected)
  })

  it('reads an HTTP-date as the seconds until it', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    expect(parseRetryAfterSeconds('Thu, 01 Jan 2026 00:00:30 GMT', now)).toBe(30)
  })

  it('never returns a negative wait for a date in the past', () => {
    const now = Date.parse('2026-01-01T00:01:00Z')
    expect(parseRetryAfterSeconds('Thu, 01 Jan 2026 00:00:30 GMT', now)).toBe(0)
  })

  it.each([[null], [''], ['   '], ['soon'], ['-5'], ['2m59.56s']])(
    'returns undefined for %j',
    (header) => {
      expect(parseRetryAfterSeconds(header)).toBeUndefined()
    },
  )
})

describe('waitForRetry', () => {
  it('resolves after the delay', async () => {
    vi.useFakeTimers()
    let resolved = false
    const wait = waitForRetry(1000, undefined).then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(999)
    expect(resolved).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await wait
    expect(resolved).toBe(true)
  })

  it('resolves at once, arming no timer, when the signal already aborted', async () => {
    vi.useFakeTimers()
    const signal = AbortSignal.abort()

    await waitForRetry(60_000, signal)

    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('resolves early and clears its timer when the signal aborts during the wait', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const wait = waitForRetry(60_000, controller.signal)
    expect(vi.getTimerCount()).toBe(1)

    controller.abort()
    await wait

    expect(vi.getTimerCount()).toBe(0)
  })

  it('removes its abort listener once the delay elapsed, so a reused signal collects none', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()

    for (let round = 0; round < 3; round++) {
      const wait = waitForRetry(10, controller.signal)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(10)
      await wait
    }

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })
})
