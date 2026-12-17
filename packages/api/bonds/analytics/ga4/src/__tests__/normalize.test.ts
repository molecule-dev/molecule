/**
 * Unit tests for the name/value fitting that keeps GA4 from silently
 * discarding events: event names, parameters, user properties and client ids.
 */
import { describe, expect, it } from 'vitest'

import {
  GA4_MAX_PARAM_VALUE_LENGTH,
  GA4_MAX_USER_PROPERTIES,
  normalizeGa4EventName,
  normalizeGa4Params,
  normalizeGa4UserProperties,
  toGa4ClientId,
} from '../normalize.js'

const bytes = (text: string): number => Buffer.byteLength(text)

/** U+00E9, a two-byte letter in UTF-8 (built from its code point so no editor can decompose it). */
const E = String.fromCodePoint(0xe9)

describe('normalizeGa4EventName', () => {
  it.each([
    ['order.placed', 'order_placed'],
    ['Signed Up!', 'Signed_Up'],
    ['user--signed   up', 'user_signed_up'],
    ['__private__', 'private'],
    ['purchase', 'purchase'],
    ['sign_up', 'sign_up'],
    ['add_to_cart', 'add_to_cart'],
  ])('turns %j into %j', (input, expected) => {
    expect(normalizeGa4EventName(input)).toBe(expected)
  })

  it('keeps case, since GA4 event names are case-sensitive', () => {
    expect(normalizeGa4EventName('Purchase')).toBe('Purchase')
  })

  it('keeps letters and digits of any script', () => {
    expect(normalizeGa4EventName(`caf${E} command${E} 2`)).toBe(`caf${E}_command${E}_2`)
  })

  it.each([
    ['error', 'event_error'],
    ['session_start', 'event_session_start'],
    ['first_visit', 'event_first_visit'],
    ['screen_view', 'event_screen_view'],
    ['user_engagement', 'event_user_engagement'],
    ['ad_impression', 'event_ad_impression'],
  ])('prefixes the reserved name %j', (input, expected) => {
    expect(normalizeGa4EventName(input)).toBe(expected)
  })

  it('prefixes a name that does not start with a letter', () => {
    expect(normalizeGa4EventName('404 page')).toBe('event_404_page')
  })

  it('turns an empty or all-symbol name into "event"', () => {
    expect(normalizeGa4EventName('')).toBe('event')
    expect(normalizeGa4EventName('!!! ...')).toBe('event')
  })

  it('cuts a long name to 40 bytes', () => {
    const name = normalizeGa4EventName('a'.repeat(50))
    expect(name).toBe('a'.repeat(40))
  })

  it('counts the 40-byte limit in UTF-8 bytes without splitting a character', () => {
    // Each E is two bytes: 30 of them (60 bytes) keep 20.
    expect(normalizeGa4EventName(E.repeat(30))).toBe(E.repeat(20))
    expect(normalizeGa4EventName(`${'a'.repeat(39)}${E}`)).toBe('a'.repeat(39))
  })

  it('cuts a prefixed name to 40 bytes too', () => {
    const name = normalizeGa4EventName(`1${'a'.repeat(45)}`)
    expect(name).toBe(`event_1${'a'.repeat(33)}`)
    expect(bytes(name)).toBe(40)
  })
})

describe('normalizeGa4Params', () => {
  it('returns an empty object for missing properties', () => {
    expect(normalizeGa4Params(undefined)).toEqual({})
    expect(normalizeGa4Params({})).toEqual({})
  })

  it('keeps strings, finite numbers and booleans as they are', () => {
    expect(normalizeGa4Params({ currency: 'USD', value: 42.5, first: true, count: 0 })).toEqual({
      currency: 'USD',
      value: 42.5,
      first: true,
      count: 0,
    })
  })

  it('fits parameter names with the event-name rules and the param_ prefix', () => {
    expect(
      normalizeGa4Params({
        'plan.name': 'pro',
        '2fa': true,
        ga_session: 's',
        google_campaign: 'c',
        firebase_conversion: 1,
        firebase_x: 2,
      }),
    ).toEqual({
      plan_name: 'pro',
      param_2fa: true,
      param_ga_session: 's',
      param_google_campaign: 'c',
      param_firebase_conversion: 1,
      param_firebase_x: 2,
    })
  })

  it('leaves out null, undefined, NaN, Infinity, functions and symbols', () => {
    expect(
      normalizeGa4Params({
        a: null,
        b: undefined,
        c: Number.NaN,
        d: Number.POSITIVE_INFINITY,
        e: Number.NEGATIVE_INFINITY,
        f: () => 1,
        g: Symbol('s'),
        kept: 1,
      }),
    ).toEqual({ kept: 1 })
  })

  it('turns a Date into its ISO string, an Error into its message and a bigint into digits', () => {
    expect(
      normalizeGa4Params({
        at: new Date('2026-12-17T10:00:00.000Z'),
        bad: new Date('not a date'),
        error: new Error('card declined'),
        big: 12345678901234567890n,
      }),
    ).toEqual({
      at: '2026-12-17T10:00:00.000Z',
      error: 'card declined',
      big: '12345678901234567890',
    })
  })

  it('flattens nested objects into parent_child names', () => {
    expect(normalizeGa4Params({ plan: { name: 'pro', tier: { level: 2 } } })).toEqual({
      plan_name: 'pro',
      plan_tier_level: 2,
    })
  })

  it('sends objects nested deeper than four levels as JSON text', () => {
    expect(normalizeGa4Params({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({
      a_b_c_d: '{"e":1}',
    })
  })

  it('sends arrays (other than items) as JSON text', () => {
    expect(normalizeGa4Params({ tags: ['a', 'b'], ids: [1n, 2] })).toEqual({
      tags: '["a","b"]',
      ids: '["1",2]',
    })
  })

  it('leaves out a value that cannot be serialized', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = [cyclic]
    expect(normalizeGa4Params({ cyclic: [cyclic], kept: 'yes' })).toEqual({ kept: 'yes' })
  })

  it('cuts strings to 100 UTF-8 bytes without splitting a character', () => {
    const params = normalizeGa4Params({
      long: 'x'.repeat(150),
      wide: `${'a'.repeat(99)}${E}`,
    })
    expect(params.long).toBe('x'.repeat(GA4_MAX_PARAM_VALUE_LENGTH))
    expect(params.wide).toBe('a'.repeat(99))
  })

  it('cuts JSON text and bigint digits to the same limit', () => {
    const params = normalizeGa4Params({ list: Array.from({ length: 100 }, (_, i) => i) })
    expect(typeof params.list).toBe('string')
    expect(bytes(String(params.list))).toBeLessThanOrEqual(GA4_MAX_PARAM_VALUE_LENGTH)
  })

  it('honors a larger maxValueLength (Google Analytics 360)', () => {
    const params = normalizeGa4Params({ long: 'x'.repeat(600) }, { maxValueLength: 500 })
    expect(params.long).toBe('x'.repeat(500))
  })

  it('falls back to 100 bytes when maxValueLength is not a finite number', () => {
    // Number(process.env.UNSET) is NaN: it must not switch truncation off.
    const params = normalizeGa4Params(
      { long: 'x'.repeat(600) },
      { maxValueLength: Number(undefined) },
    )
    expect(params.long).toBe('x'.repeat(GA4_MAX_PARAM_VALUE_LENGTH))
  })

  it('allows 256 bytes for the page_view page fields only', () => {
    const url = `https://example.com/${'p'.repeat(400)}`
    const page = normalizeGa4Params(
      { page_location: url, page_title: 't'.repeat(300), page_category: 'c'.repeat(300) },
      { eventName: 'page_view' },
    )
    expect(bytes(String(page.page_location))).toBe(256)
    expect(bytes(String(page.page_title))).toBe(256)
    expect(bytes(String(page.page_category))).toBe(100)

    const other = normalizeGa4Params({ page_location: url }, { eventName: 'purchase' })
    expect(bytes(String(other.page_location))).toBe(100)
  })

  it('keeps the first 25 parameters, in order', () => {
    const properties = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, i]))
    const params = normalizeGa4Params(properties)
    expect(Object.keys(params)).toEqual(Array.from({ length: 25 }, (_, i) => `p${i}`))
  })

  it('lets the first of two names that fit to the same name keep it', () => {
    expect(normalizeGa4Params({ 'page-title': 'first', page_title: 'second' })).toEqual({
      page_title: 'first',
    })
  })

  it('does not let a left-out value hold a name or a slot', () => {
    expect(normalizeGa4Params({ 'page-title': null, page_title: 'second' })).toEqual({
      page_title: 'second',
    })
    const properties = {
      empty: null,
      ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, i])),
    }
    expect(Object.keys(normalizeGa4Params(properties))).toHaveLength(25)
  })

  describe('ecommerce items', () => {
    it('keeps an array of objects, fitting each item the same way', () => {
      const params = normalizeGa4Params({
        currency: 'USD',
        value: 30,
        items: [
          { item_id: 'sku_1', 'item name': 'Shirt', price: 10, quantity: 2, extra: null },
          'not an item',
          { item_id: 'sku_2', item_name: 'x'.repeat(150) },
          {},
        ],
      })
      expect(params).toEqual({
        currency: 'USD',
        value: 30,
        items: [
          { item_id: 'sku_1', item_name: 'Shirt', price: 10, quantity: 2 },
          { item_id: 'sku_2', item_name: 'x'.repeat(100) },
        ],
      })
    })

    it('counts items as one of the 25 parameter slots', () => {
      const properties = {
        ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, i])),
        items: [{ item_id: 'sku_1' }],
      }
      const params = normalizeGa4Params(properties)
      expect(Object.keys(params)).toHaveLength(25)
      expect(params.items).toEqual([{ item_id: 'sku_1' }])
      expect(params.p23).toBe(23)
      expect(params.p24).toBeUndefined()
    })

    it('leaves items out when no entry is an object', () => {
      expect(normalizeGa4Params({ items: ['a', 1], value: 1 })).toEqual({ value: 1 })
    })

    it('treats a non-array items value as an ordinary parameter', () => {
      expect(normalizeGa4Params({ items: 'three' })).toEqual({ items: 'three' })
    })
  })
})

describe('normalizeGa4UserProperties', () => {
  it('wraps each value the way the protocol expects', () => {
    expect(normalizeGa4UserProperties({ plan: 'pro', seats: 5, trial: false })).toEqual({
      plan: { value: 'pro' },
      seats: { value: 5 },
      trial: { value: false },
    })
  })

  it('returns an empty object for missing traits', () => {
    expect(normalizeGa4UserProperties(undefined)).toEqual({})
  })

  it('cuts names to 24 bytes and values to 36 bytes', () => {
    const props = normalizeGa4UserProperties({ ['n'.repeat(30)]: 'v'.repeat(50) })
    expect(props).toEqual({ ['n'.repeat(24)]: { value: 'v'.repeat(36) } })
  })

  it('prefixes reserved names with prop_', () => {
    expect(
      normalizeGa4UserProperties({
        user_id: 'u',
        first_visit_time: 1,
        ga_plan: 'p',
        google_x: 'g',
        firebase_y: 'f',
      }),
    ).toEqual({
      prop_user_id: { value: 'u' },
      prop_first_visit_time: { value: 1 },
      prop_ga_plan: { value: 'p' },
      prop_google_x: { value: 'g' },
      prop_firebase_y: { value: 'f' },
    })
  })

  it('keeps the first 25 properties and leaves out unusable values', () => {
    const traits = {
      skipped: null,
      ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, `v${i}`])),
    }
    const props = normalizeGa4UserProperties(traits)
    expect(Object.keys(props)).toHaveLength(GA4_MAX_USER_PROPERTIES)
    expect(Object.keys(props)[0]).toBe('t0')
    expect(props.skipped).toBeUndefined()
  })

  it('flattens nested traits', () => {
    expect(normalizeGa4UserProperties({ company: { size: 'large' } })).toEqual({
      company_size: { value: 'large' },
    })
  })
})

describe('toGa4ClientId', () => {
  it('passes a GA4 client id through untouched', () => {
    expect(toGa4ClientId('1234567890.1700000000')).toBe('1234567890.1700000000')
  })

  it('passes a whole _ga cookie value through untouched', () => {
    expect(toGa4ClientId('GA1.1.1234567890.1700000000')).toBe('GA1.1.1234567890.1700000000')
  })

  it('trims surrounding whitespace', () => {
    expect(toGa4ClientId('  123.456 \n')).toBe('123.456')
  })

  it('maps any other id to a stable <number>.<number>', () => {
    expect(toGa4ClientId('u_123')).toBe('1745421043.145535944')
    expect(toGa4ClientId('u_123')).toBe(toGa4ClientId(' u_123 '))
    expect(toGa4ClientId('u_124')).not.toBe(toGa4ClientId('u_123'))
  })

  it.each(['anonymous', '6f1c2c1e-6f0b-4b39-9c38-0d1b2b8f9e11', 'GA1.2.3', '1.2.3', ''])(
    'maps %j to two numbers between 1 and 2^31 - 1',
    (id) => {
      const clientId = toGa4ClientId(id)
      expect(clientId).toMatch(/^\d+\.\d+$/)
      for (const part of clientId.split('.').map(Number)) {
        expect(part).toBeGreaterThanOrEqual(1)
        expect(part).toBeLessThanOrEqual(2_147_483_647)
      }
    },
  )
})
