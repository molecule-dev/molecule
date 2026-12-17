/**
 * Tests for `redactObject()`: deep copies, sensitive keys, cycles, special
 * object types and immutability of the input.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { redactObject } from '../provider.js'
import {
  CIRCULAR,
  MAX_DEPTH,
  SENSITIVE_MASK,
  SENSITIVE_PLACEHOLDER,
  TRUNCATED,
} from '../redact-object.js'

/**
 * Recursively freezes a value, so any write by the code under test throws.
 *
 * @param value - The value to freeze.
 * @returns The same value, frozen.
 */
const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(Reflect.get(value, key))
  }
  return value
}

describe('deep redaction', () => {
  it('redacts strings in nested objects and arrays', () => {
    const input = {
      user: { email: 'jane@example.com', tags: ['vip', 'ip 10.0.0.1'] },
      messages: [{ body: 'card 4111 1111 1111 1111' }, { body: 'hello' }],
      count: 3,
      active: true,
      missing: null,
      nothing: undefined,
    }
    expect(redactObject(input)).toEqual({
      user: { email: '[EMAIL]', tags: ['vip', 'ip [IP_ADDRESS]'] },
      messages: [{ body: 'card [CREDIT_CARD]' }, { body: 'hello' }],
      count: 3,
      active: true,
      missing: null,
      nothing: undefined,
    })
  })

  it('never mutates the input and returns new containers', () => {
    const input = deepFreeze({ a: { b: ['jane@example.com'] }, password: 'hunter2' })
    const before = JSON.stringify(input)
    const output = redactObject(input)
    expect(JSON.stringify(input)).toBe(before)
    expect(output).not.toBe(input)
    expect(output.a).not.toBe(input.a)
    expect(output.a.b).not.toBe(input.a.b)
    expect(output).toEqual({ a: { b: ['[EMAIL]'] }, password: SENSITIVE_PLACEHOLDER })
  })

  it('handles top-level primitives', () => {
    expect(redactObject('jane@example.com')).toBe('[EMAIL]')
    expect(redactObject(42)).toBe(42)
    expect(redactObject(null)).toBeNull()
    expect(redactObject(undefined)).toBeUndefined()
    expect(redactObject(true)).toBe(true)
  })

  it('applies the mode and types options to nested strings', () => {
    const input = { email: 'jane@example.com', ip: '10.0.0.1' }
    expect(redactObject(input, { mode: 'mask', types: ['email'] })).toEqual({
      email: '****@*******.***',
      ip: '10.0.0.1',
    })
  })

  it('keeps sparse array holes and null-prototype objects', () => {
    const sparse: string[] = []
    sparse[2] = 'jane@example.com'
    const output = redactObject(sparse)
    expect(output).toHaveLength(3)
    expect(1 in output).toBe(false)
    expect(output[2]).toBe('[EMAIL]')

    const bare: Record<string, unknown> = Object.create(null)
    bare.email = 'jane@example.com'
    const copy = redactObject(bare)
    expect(Object.getPrototypeOf(copy)).toBeNull()
    expect(copy.email).toBe('[EMAIL]')
  })
})

describe('sensitive keys', () => {
  it('replaces default sensitive properties whole, whatever they hold', () => {
    const output = redactObject({
      password: 'hunter2',
      newPassword: 'p4ss',
      db_password: 'x',
      apiKey: 'plain-text-no-pattern',
      'x-api-key': 'abc',
      accessToken: 'opaque',
      refresh_token: { nested: 'value' },
      Authorization: 'Basic abc',
      cookie: 'sid=1',
      'Set-Cookie': ['a=1'],
      ssn: 123456789,
      clientSecret: 'shh',
      cardNumber: '4111111111111111',
      cvv: 123,
    })
    for (const value of Object.values(output)) expect(value).toBe(SENSITIVE_PLACEHOLDER)
  })

  it('leaves look-alike names alone', () => {
    const input = {
      maxTokens: 1024,
      prompt_tokens: 10,
      tokenizer: 'cl100k',
      secretary: 'Ann',
      keyboard: 'us',
    }
    expect(redactObject(input)).toEqual(input)
  })

  it('keeps null, undefined and booleans under sensitive keys (no secret to hide)', () => {
    expect(redactObject({ password: null, token: undefined, isSecret: true })).toEqual({
      password: null,
      token: undefined,
      isSecret: true,
    })
  })

  it('adds caller sensitiveKeys to the defaults (never replaces them)', () => {
    expect(
      redactObject(
        {
          dateOfBirth: '1990-01-01',
          date_of_birth: '1990-01-01',
          password: 'hunter2',
          name: 'Ann',
        },
        { sensitiveKeys: ['dateOfBirth'] },
      ),
    ).toEqual({
      dateOfBirth: SENSITIVE_PLACEHOLDER,
      date_of_birth: SENSITIVE_PLACEHOLDER,
      password: SENSITIVE_PLACEHOLDER,
      name: 'Ann',
    })
  })

  it('uses a fixed-length mask in mask mode and drops the key in remove mode', () => {
    expect(redactObject({ password: 'a-very-long-password' }, { mode: 'mask' })).toEqual({
      password: SENSITIVE_MASK,
    })
    expect(redactObject({ password: 'x', name: 'Ann' }, { mode: 'remove' })).toEqual({
      name: 'Ann',
    })
  })

  it('never hashes a sensitive value (equal hashes would reveal matching secrets)', () => {
    expect(
      redactObject(
        { password: 'same', token: 'same' },
        { mode: 'hash', hashSalt: 'unit-test-salt-0123456789' },
      ),
    ).toEqual({ password: SENSITIVE_PLACEHOLDER, token: SENSITIVE_PLACEHOLDER })
  })

  it('rejects malformed sensitiveKeys', () => {
    expect(() => redactObject({}, { sensitiveKeys: [''] })).toThrow(TypeError)
    expect(() => redactObject({}, { sensitiveKeys: ['--'] })).toThrow(/letters or digits/)
    expect(() => redactObject({}, { sensitiveKeys: 'password' as unknown as string[] })).toThrow(
      TypeError,
    )
  })
})

describe('property-name context', () => {
  it('catches bare numbers when the property name says what they are', () => {
    expect(
      redactObject({
        phone: '2125550100',
        mobilePhone: 2125550100,
        phone_numbers: ['020 7946 0958'],
        contact: { tel: '07700 900123' },
        ssnOnFile: '123456789',
        socialSecurityNumber: '123456789',
        orderNumber: 2125550100,
        invoice: '123456789',
      }),
    ).toEqual({
      phone: '[PHONE]',
      mobilePhone: '[PHONE]',
      phone_numbers: ['[PHONE]'],
      contact: { tel: '[PHONE]' },
      // Context from the key name; a sensitive key wins outright.
      ssnOnFile: '[SSN]',
      socialSecurityNumber: SENSITIVE_PLACEHOLDER,
      orderNumber: 2125550100,
      invoice: '123456789',
    })
  })

  it('scans integers for card numbers and keeps other numbers', () => {
    expect(
      redactObject({ n: 4111111111111111, big: 4111111111111111n, small: 42, pi: 3.14 }),
    ).toEqual({
      n: '[CREDIT_CARD]',
      big: '[CREDIT_CARD]',
      small: 42,
      pi: 3.14,
    })
  })
})

describe('keys', () => {
  it('redacts PII in keys and de-duplicates colliding results', () => {
    const output = redactObject({
      'jane@example.com': 1,
      'john@example.com': 2,
      '[EMAIL]_2': 3,
      plain: 4,
    })
    expect(output).toEqual({ '[EMAIL]': 1, '[EMAIL]_2': 2, '[EMAIL]_2_2': 3, plain: 4 })
  })

  it('copies a __proto__ key as data without changing the prototype', () => {
    const input = JSON.parse('{"__proto__": {"email": "jane@example.com"}}') as Record<
      string,
      unknown
    >
    const output = redactObject(input)
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
    expect(Object.hasOwn(output, '__proto__')).toBe(true)
    expect(Reflect.get(output, '__proto__')).toEqual({ email: '[EMAIL]' })
  })
})

describe('cycles and depth', () => {
  it('replaces a self-reference with [Circular]', () => {
    const input: Record<string, unknown> = { email: 'jane@example.com' }
    input.self = input
    expect(redactObject(input)).toEqual({ email: '[EMAIL]', self: CIRCULAR })
  })

  it('handles mutual cycles through arrays, Maps and Sets', () => {
    const a: Record<string, unknown> = { name: 'a' }
    const b: Record<string, unknown> = { name: 'b', parent: a }
    a.children = [b]
    const map = new Map<string, unknown>()
    map.set('me', map)
    const set = new Set<unknown>()
    set.add(set)
    a.map = map
    a.set = set

    const output = redactObject(a)
    expect(output.children).toEqual([{ name: 'b', parent: CIRCULAR }])
    expect(output.map).toEqual(new Map([['me', CIRCULAR]]))
    expect(output.set).toEqual(new Set([CIRCULAR]))
  })

  it('copies shared (non-cyclic) references instead of calling them circular', () => {
    const shared = { email: 'jane@example.com' }
    expect(redactObject({ first: shared, second: shared, list: [shared, shared] })).toEqual({
      first: { email: '[EMAIL]' },
      second: { email: '[EMAIL]' },
      list: [{ email: '[EMAIL]' }, { email: '[EMAIL]' }],
    })
  })

  it('truncates nesting deeper than MAX_DEPTH instead of overflowing the stack', () => {
    let deep: unknown = 'jane@example.com'
    for (let i = 0; i < 20_000; i++) deep = [deep]
    let output: unknown = redactObject(deep)
    let depth = 0
    while (Array.isArray(output)) {
      output = output[0]
      depth++
    }
    expect(depth).toBe(MAX_DEPTH)
    expect(output).toBe(TRUNCATED)
  })
})

describe('special objects', () => {
  it('copies Maps and Sets, redacting keys, values and sensitive entries', () => {
    const output = redactObject({
      map: new Map<unknown, unknown>([
        ['jane@example.com', 'ip 10.0.0.1'],
        ['password', 'hunter2'],
        [7, 'john@example.com'],
      ]),
      set: new Set(['jane@example.com', 'hello']),
    })
    expect(output.map).toEqual(
      new Map<unknown, unknown>([
        ['[EMAIL]', 'ip [IP_ADDRESS]'],
        ['password', SENSITIVE_PLACEHOLDER],
        [7, '[EMAIL]'],
      ]),
    )
    expect(output.set).toEqual(new Set(['[EMAIL]', 'hello']))
  })

  it('copies Errors with their prototype and redacted message, stack, cause and fields', () => {
    class NotFoundError extends Error {
      statusCode = 404
      email = 'jane@example.com'
    }
    const error = new NotFoundError('No user jane@example.com', {
      cause: new Error('lookup 10.0.0.1 failed'),
    })
    const copy = redactObject({ error }).error
    expect(copy).toBeInstanceOf(NotFoundError)
    expect(copy).not.toBe(error)
    expect(copy.message).toBe('No user [EMAIL]')
    expect(copy.stack).not.toContain('jane@example.com')
    expect(copy.stack).toContain('No user [EMAIL]')
    expect((copy.cause as Error).message).toBe('lookup [IP_ADDRESS] failed')
    expect(copy.statusCode).toBe(404)
    expect(copy.email).toBe('[EMAIL]')
    expect(Object.keys(copy)).toEqual(['statusCode', 'email'])
    expect(error.message).toBe('No user jane@example.com')
  })

  it('copies the errors of an AggregateError', () => {
    const error = new AggregateError([new Error('jane@example.com')], 'many')
    const copy = redactObject(error)
    expect(copy).toBeInstanceOf(AggregateError)
    expect(copy.errors.map((inner: Error) => inner.message)).toEqual(['[EMAIL]'])
  })

  it('returns Dates, RegExps and binary buffers as-is', () => {
    const date = new Date('2026-12-17T00:00:00Z')
    const regex = /jane@example\.com/
    const bytes = new Uint8Array([1, 2, 3])
    const buffer = Buffer.from('jane@example.com')
    const output = redactObject({ date, regex, bytes, buffer })
    expect(output.date).toBe(date)
    expect(output.regex).toBe(regex)
    expect(output.bytes).toBe(bytes)
    expect(output.buffer).toBe(buffer)
  })

  it('turns URLs into their redacted string', () => {
    expect(redactObject({ url: new URL('https://example.com/?email=jane@example.com') })).toEqual({
      url: 'https://example.com/?email=[EMAIL]',
    })
  })

  it('copies other class instances as plain objects of their own fields', () => {
    class Customer {
      constructor(
        public email: string,
        public visits: number,
      ) {}

      greet(): string {
        return `hi ${this.email}`
      }
    }
    const output = redactObject({ customer: new Customer('jane@example.com', 3) })
    expect(output.customer).toEqual({ email: '[EMAIL]', visits: 3 })
    expect(Object.getPrototypeOf(output.customer)).toBe(Object.prototype)
  })

  it('returns functions and symbols unchanged', () => {
    const fn = (): string => 'jane@example.com'
    const symbol = Symbol('jane@example.com')
    const output = redactObject({ fn, symbol })
    expect(output.fn).toBe(fn)
    expect(output.symbol).toBe(symbol)
  })
})
