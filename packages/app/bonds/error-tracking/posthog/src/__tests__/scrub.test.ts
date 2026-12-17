import { describe, expect, it } from 'vitest'

import {
  isSensitiveKey,
  MAX_ARRAY_LENGTH,
  MAX_DEPTH,
  MAX_OBJECT_KEYS,
  MAX_STRING_LENGTH,
  REDACTED,
  scrubEvent,
  scrubText,
} from '../scrub.js'
import type { PostHogExceptionEvent, PostHogExceptionProperties } from '../types.js'

/** A JWT-shaped value assembled at runtime so no token literal sits in source. */
const FAKE_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.')

const eventWith = (properties: Record<string, unknown>): PostHogExceptionEvent => ({
  event: '$exception',
  uuid: '01234567-89ab-4def-8123-456789abcdef',
  distinct_id: '4111111111111111',
  timestamp: '2026-12-17T00:00:00.000Z',
  properties: {
    $exception_list: [],
    $exception_level: 'error',
    $lib: 'test',
    $lib_version: '0',
    ...properties,
  } as PostHogExceptionProperties,
})

describe('isSensitiveKey', () => {
  it('matches credential, card and national-id names in any casing or separator style', () => {
    for (const key of [
      'password',
      'X-Api-Key',
      'refresh_token',
      'cardNumber',
      'CVV',
      'ssn',
      'iban',
    ]) {
      expect(isSensitiveKey(key)).toBe(true)
    }
    for (const key of ['$exception_list', '$current_url', 'distinct_id', 'pancake', 'username']) {
      expect(isSensitiveKey(key)).toBe(false)
    }
  })
})

describe('scrubText', () => {
  it('redacts bearer tokens, JWTs and Luhn-valid card numbers', () => {
    expect(scrubText('Authorization: Bearer abc.def-ghi')).toBe(`Authorization: Bearer ${REDACTED}`)
    expect(scrubText(`token ${FAKE_JWT} here`)).toBe(`token ${REDACTED} here`)
    expect(scrubText('card 4111 1111 1111 1111 declined')).toBe(`card ${REDACTED} declined`)
  })

  it('keeps timestamps and non-Luhn digit runs', () => {
    expect(scrubText('at 1734393600000 ms')).toBe('at 1734393600000 ms')
    expect(scrubText('order 4111111111111112')).toBe('order 4111111111111112')
  })

  it('caps very long strings with a marker', () => {
    const scrubbed = scrubText('a'.repeat(MAX_STRING_LENGTH + 10))
    expect(scrubbed).toBe(`${'a'.repeat(MAX_STRING_LENGTH)}...[truncated 10 characters]`)
  })
})

describe('scrubEvent', () => {
  it('redacts credentials anywhere in the properties', () => {
    const scrubbed = scrubEvent(
      eventWith({
        $current_url: 'https://app.example.com/reset?token=leak-url&page=2',
        extra: { password: 'leak-password', note: `Bearer leak-bearer`, nested: { apiKey: 'k' } },
        breadcrumbs: [{ message: `jwt ${FAKE_JWT}`, data: { cvv: '123' } }],
      }),
    )
    const text = JSON.stringify(scrubbed)
    expect(text).not.toMatch(/leak-url|leak-password|leak-bearer|eyJhbGci/)
    expect(scrubbed.properties.extra).toEqual({
      password: REDACTED,
      note: `Bearer ${REDACTED}`,
      nested: { apiKey: REDACTED },
    })
    expect(String(scrubbed.properties.$current_url)).toContain('page=2')
  })

  it('keeps the identifiers unchanged, including a numeric distinct id', () => {
    const event = eventWith({})
    const scrubbed = scrubEvent(event)
    expect(scrubbed.uuid).toBe(event.uuid)
    expect(scrubbed.timestamp).toBe(event.timestamp)
    expect(scrubbed.distinct_id).toBe('4111111111111111')
    expect(scrubbed.event).toBe('$exception')
  })

  it('enforces array, key-count and depth limits', () => {
    const wide: Record<string, number> = {}
    for (let index = 0; index < MAX_OBJECT_KEYS + 5; index++) wide[`k${index}`] = index
    let deep: Record<string, unknown> = { leaf: true }
    for (let index = 0; index < MAX_DEPTH + 5; index++) deep = { child: deep }

    const scrubbed = scrubEvent(
      eventWith({ list: Array.from({ length: MAX_ARRAY_LENGTH + 3 }, (_, i) => i), wide, deep }),
    )
    const list = scrubbed.properties.list as unknown[]
    expect(list).toHaveLength(MAX_ARRAY_LENGTH + 1)
    expect(list[MAX_ARRAY_LENGTH]).toBe('[3 more items]')
    const keptWide = scrubbed.properties.wide as Record<string, unknown>
    expect(Object.keys(keptWide)).toHaveLength(MAX_OBJECT_KEYS + 1)
    expect(keptWide['...']).toBe('[5 more keys]')
    expect(JSON.stringify(scrubbed.properties.deep)).toContain('[Object]')
  })

  it('does not modify the input event', () => {
    const event = eventWith({ extra: { password: 'kept-in-input' } })
    scrubEvent(event)
    expect((event.properties.extra as Record<string, unknown>).password).toBe('kept-in-input')
  })
})
