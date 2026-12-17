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
import type { SentryEvent } from '../types.js'

/** Test credentials are assembled at runtime so no secret-shaped literal sits in source. */
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'c2lnbmF0dXJlLXZhbHVl'].join('.')
const VISA = ['4111', '1111', '1111', '1111'].join(' ')
const MASTERCARD_GROUPS = ['5555', '5555', '5555', '4444']

const baseEvent = (overrides: Partial<SentryEvent> = {}): SentryEvent => ({
  event_id: '0123456789abcdef0123456789abcdef',
  timestamp: 1_734_451_200.5,
  platform: 'javascript',
  level: 'error',
  sdk: { name: 'test', version: '1.0.0' },
  ...overrides,
})

describe('scrubEvent', () => {
  it('redacts credential-named fields anywhere in the event', () => {
    const scrubbed = scrubEvent(
      baseEvent({
        extra: {
          authorization: 'Basic not-a-real-credential',
          cookie: 'sid=abc',
          password: 'hunter2',
          token: 't-1',
          secret: 's-1',
          apiKey: 'k-1',
          creditCard: { number: VISA, cvv: '123' },
          cardNumber: MASTERCARD_GROUPS.join(''),
          nested: { headers: { Authorization: 'Bearer x' }, cvc: '999', orderId: 'o-1' },
        },
        tags: { refreshToken: 'r-1', feature: 'checkout' },
      }),
    )

    expect(scrubbed.extra).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      password: REDACTED,
      token: REDACTED,
      secret: REDACTED,
      apiKey: REDACTED,
      creditCard: REDACTED,
      cardNumber: REDACTED,
      // app-logger omits credential headers under a `headers` key entirely rather than marking them.
      nested: { headers: {}, cvc: REDACTED, orderId: 'o-1' },
    })
    expect(scrubbed.tags).toEqual({ refreshToken: REDACTED, feature: 'checkout' })
  })

  it('redacts credentials inside URLs, messages, breadcrumbs and stack filenames', () => {
    const scrubbed = scrubEvent(
      baseEvent({
        message: `GET https://api.example.com/me?access_token=leak1&page=2 failed with Bearer ${JWT}`,
        request: { url: 'https://app.example.com/reset?token=leak2#done' },
        breadcrumbs: [
          {
            timestamp: 1,
            category: 'http',
            data: { url: 'https://' + 'user:pass' + '@api.example.com/x?apiKey=leak3' },
          },
        ],
        exception: {
          values: [
            {
              type: 'Error',
              value: `card ${VISA} declined`,
              stacktrace: {
                frames: [{ filename: 'https://app.example.com/a.js?sig=leak4', lineno: 1 }],
              },
            },
          ],
        },
      }),
    )

    const wire = JSON.stringify(scrubbed)
    for (const leak of ['leak1', 'leak2', 'leak3', 'leak4', JWT, VISA, 'user:pass', 'pass@']) {
      expect(wire).not.toContain(leak)
    }
    expect(scrubbed.message).toBe(
      `GET https://api.example.com/me?access_token=${REDACTED}&page=2 failed with Bearer ${REDACTED}`,
    )
    expect(scrubbed.exception?.values[0].value).toBe(`card ${REDACTED} declined`)
    // Safe parts survive.
    expect(scrubbed.request?.url).toContain('https://app.example.com/reset?token=')
    expect(scrubbed.exception?.values[0].stacktrace?.frames[0].lineno).toBe(1)
  })

  it('keeps structural fields and non-sensitive values intact', () => {
    const event = baseEvent({
      release: 'web@1.2.3',
      environment: 'production',
      user: { id: 'u-1', email: 'ada@example.com', username: 'ada' },
      contexts: { react: { componentStack: '\n    at Checkout\n    at App' } },
      transaction: '/orders/:id',
      extra: { className: 'Checkout', total: 42.5, ok: true, nothing: null },
    })
    const scrubbed = scrubEvent(event)
    expect(scrubbed).toEqual(event)
  })

  it('does not modify the input event', () => {
    const event = baseEvent({ extra: { password: 'hunter2' } })
    scrubEvent(event)
    expect(event.extra).toEqual({ password: 'hunter2' })
  })

  it('caps string length, array length, key count and depth', () => {
    let deep: Record<string, unknown> = { leaf: 'bottom' }
    for (let level = 0; level < MAX_DEPTH + 5; level++) deep = { child: deep }

    const scrubbed = scrubEvent(
      baseEvent({
        extra: {
          long: 'x'.repeat(MAX_STRING_LENGTH + 10),
          list: Array.from({ length: MAX_ARRAY_LENGTH + 5 }, (_value, index) => index),
          wide: Object.fromEntries(
            Array.from({ length: MAX_OBJECT_KEYS + 3 }, (_value, index) => [`k${index}`, index]),
          ),
          deep,
        },
      }),
    )
    const extra = scrubbed.extra as Record<string, unknown>

    expect(extra.long).toBe(`${'x'.repeat(MAX_STRING_LENGTH)}...[truncated 10 characters]`)
    const list = extra.list as unknown[]
    expect(list).toHaveLength(MAX_ARRAY_LENGTH + 1)
    expect(list[MAX_ARRAY_LENGTH]).toBe('[5 more items]')
    const wide = extra.wide as Record<string, unknown>
    expect(Object.keys(wide)).toHaveLength(MAX_OBJECT_KEYS + 1)
    expect(wide['...']).toBe('[3 more keys]')
    expect(JSON.stringify(extra.deep)).toContain('"[Object]"')
    expect(JSON.stringify(extra.deep)).not.toContain('bottom')
  })

  it('serializes values JSON cannot carry and survives cycles', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = cyclic
    const scrubbed = scrubEvent(
      baseEvent({ extra: { big: BigInt(12), fn: () => 1, cyclic, when: new Date(0) } }),
    )
    expect(() => JSON.stringify(scrubbed)).not.toThrow()
    const extra = scrubbed.extra as Record<string, unknown>
    expect(extra.cyclic).toEqual({ name: 'loop', self: '[Circular]' })
    expect(extra.when).toBe('1970-01-01T00:00:00.000Z')
  })

  it('keeps an own __proto__ key as data, never as a prototype', () => {
    const extra = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>
    const scrubbed = scrubEvent(baseEvent({ extra }))
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(scrubbed.extra)).toBe(Object.prototype)
  })
})

describe('scrubText', () => {
  it('redacts bearer tokens and raw JWTs in free text', () => {
    expect(scrubText('auth with bearer abc.DEF-123_~+/= now')).toBe(
      `auth with bearer ${REDACTED} now`,
    )
    expect(scrubText(`jwt=${JWT};`)).toBe(`jwt=${REDACTED};`)
  })

  it('redacts Luhn-valid card numbers but not timestamps, ids or invalid numbers', () => {
    expect(scrubText(`paid with ${VISA}`)).toBe(`paid with ${REDACTED}`)
    expect(scrubText(`paid with ${MASTERCARD_GROUPS.join('-')}`)).toBe(`paid with ${REDACTED}`)
    expect(scrubText('paid with 4111111111111112')).toBe('paid with 4111111111111112')
    expect(scrubText('at 1734451200000 ms')).toBe('at 1734451200000 ms')
    expect(scrubText('order 12345678')).toBe('order 12345678')
  })

  it('is idempotent on already-redacted text', () => {
    const once = scrubText(`Bearer abc ${VISA}`)
    expect(scrubText(once)).toBe(once)
  })
})

describe('isSensitiveKey', () => {
  it.each([
    'password',
    'userPassword',
    'csrf_token',
    'X-Api-Key',
    'apikey',
    'client_secret',
    'Authorization',
    'set-cookie',
    'creditCard',
    'card_number',
    'cvv',
    'CVC2',
    'ssn',
    'socialSecurityNumber',
  ])('flags %s', (key) => {
    expect(isSensitiveKey(key)).toBe(true)
  })

  it.each(['className', 'orderId', 'status', 'pane', 'filename', 'description', 'user_agent'])(
    'does not flag %s',
    (key) => {
      expect(isSensitiveKey(key)).toBe(false)
    },
  )
})
