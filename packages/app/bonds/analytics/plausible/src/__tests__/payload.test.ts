import { describe, expect, it } from 'vitest'

import {
  buildEventPayload,
  normalizeDomain,
  PLAUSIBLE_MAX_PROP_KEY_BYTES,
  PLAUSIBLE_MAX_PROP_VALUE_BYTES,
  PLAUSIBLE_MAX_PROPS,
  PLAUSIBLE_MAX_URL_BYTES,
  PLAUSIBLE_PAGEVIEW_EVENT,
  toRevenue,
} from '../payload.js'

const base = { name: 'Signup', url: 'https://app.example.com/', domain: 'example.com' }
const bytes = (text: string): number => new TextEncoder().encode(text).length

describe('buildEventPayload', () => {
  it('builds the short-key body Plausible expects', () => {
    expect(buildEventPayload(base)).toEqual({
      n: 'Signup',
      u: 'https://app.example.com/',
      d: 'example.com',
      r: null,
    })
    expect(PLAUSIBLE_PAGEVIEW_EVENT).toBe('pageview')
  })

  describe('URL scrubbing', () => {
    it('redacts credential-named query parameters and keeps ordinary ones', () => {
      const payload = buildEventPayload({
        ...base,
        url: 'https://app.example.com/p?token=abc123&page=2&access_token=t0k&utm_source=news',
      })
      expect(payload.u).toBe(
        'https://app.example.com/p?token=[REDACTED]&page=2&access_token=[REDACTED]&utm_source=news',
      )
      expect(payload.u).not.toContain('abc123')
      expect(payload.u).not.toContain('t0k')
    })

    it('removes userinfo from the page URL', () => {
      const payload = buildEventPayload({
        ...base,
        url: 'https://' + 'alice:s3cret' + '@app.example.com/x',
      })
      expect(payload.u).toBe('https://app.example.com/x')
    })

    it('removes the fragment unless hashMode is set', () => {
      const url = 'https://app.example.com/callback?page=1#access_token=leak'
      expect(buildEventPayload({ ...base, url }).u).toBe('https://app.example.com/callback?page=1')
      expect(buildEventPayload({ ...base, url }).h).toBeUndefined()
    })

    it('keeps the fragment route in hashMode, scrubs its parameters and sets h: 1', () => {
      const payload = buildEventPayload({
        ...base,
        url: 'https://app.example.com/#/reset?code=abc&step=2',
        hashMode: true,
      })
      expect(payload.u).toBe('https://app.example.com/#/reset?code=[REDACTED]&step=2')
      expect(payload.h).toBe(1)
    })

    it('scrubs text that is not an absolute URL', () => {
      expect(buildEventPayload({ ...base, url: '/path?api_key=xyz&q=ok#frag' }).u).toBe(
        '/path?api_key=[REDACTED]&q=ok',
      )
      expect(
        buildEventPayload({ ...base, url: '/path?api_key=xyz#/route', hashMode: true }).u,
      ).toBe('/path?api_key=[REDACTED]#/route')
    })

    it('scrubs the referrer and always removes its fragment', () => {
      const payload = buildEventPayload({
        ...base,
        referrer: 'https://' + 'bob:pw' + '@ref.example.com/a?session=xyz&ref=1#secret',
        hashMode: true,
      })
      expect(payload.r).toBe('https://ref.example.com/a?session=[REDACTED]&ref=1')
    })

    it('sends null for an empty or missing referrer', () => {
      expect(buildEventPayload({ ...base, referrer: '' }).r).toBeNull()
      expect(buildEventPayload({ ...base, referrer: null }).r).toBeNull()
      expect(buildEventPayload(base).r).toBeNull()
    })
  })

  describe('URL size limit', () => {
    it('drops the query string of a URL over the limit', () => {
      const url = `https://app.example.com/search?q=${'x'.repeat(PLAUSIBLE_MAX_URL_BYTES)}`
      expect(buildEventPayload({ ...base, url }).u).toBe('https://app.example.com/search')
    })

    it('keeps a URL exactly at the limit', () => {
      const prefix = 'https://app.example.com/search?q='
      const url = `${prefix}${'x'.repeat(PLAUSIBLE_MAX_URL_BYTES - prefix.length)}`
      expect(bytes(url)).toBe(PLAUSIBLE_MAX_URL_BYTES)
      expect(buildEventPayload({ ...base, url }).u).toBe(url)
    })

    it('keeps the fragment route in hashMode when the page query string is dropped', () => {
      const url = `https://app.example.com/?big=${'x'.repeat(PLAUSIBLE_MAX_URL_BYTES)}#/orders`
      expect(buildEventPayload({ ...base, url, hashMode: true }).u).toBe(
        'https://app.example.com/#/orders',
      )
    })

    it("drops the fragment's own query string when the route is still too long", () => {
      const url = `https://app.example.com/#/search?q=${'x'.repeat(PLAUSIBLE_MAX_URL_BYTES)}`
      expect(buildEventPayload({ ...base, url, hashMode: true }).u).toBe(
        'https://app.example.com/#/search',
      )
    })

    it('sends a path that is still too long as it is', () => {
      const url = `https://app.example.com/${'p'.repeat(PLAUSIBLE_MAX_URL_BYTES)}?q=1`
      expect(buildEventPayload({ ...base, url }).u).toBe(
        `https://app.example.com/${'p'.repeat(PLAUSIBLE_MAX_URL_BYTES)}`,
      )
    })
  })

  describe('properties', () => {
    it('redacts credential-named properties at any depth', () => {
      const payload = buildEventPayload({
        ...base,
        properties: {
          token: 'tok',
          apiKey: 'k',
          accessToken: 'a',
          password: 'p',
          authorization: 'Bearer x',
          session_id: 's',
          user: { password: 'nested', plan: 'pro' },
          plan: 'pro',
        },
      })
      expect(payload.p).toEqual({
        token: '[REDACTED]',
        apiKey: '[REDACTED]',
        accessToken: '[REDACTED]',
        password: '[REDACTED]',
        authorization: '[REDACTED]',
        session_id: '[REDACTED]',
        user: '{"password":"[REDACTED]","plan":"pro"}',
        plan: 'pro',
      })
    })

    it('keeps names that only look like credentials', () => {
      const payload = buildEventPayload({
        ...base,
        properties: { errorCode: 'E42', statusCode: 404, i18nKey: 'checkout.title' },
      })
      expect(payload.p).toEqual({ errorCode: 'E42', statusCode: 404, i18nKey: 'checkout.title' })
    })

    it('redacts credential parameters inside URL-valued properties', () => {
      const payload = buildEventPayload({
        ...base,
        properties: { link: 'https://app.example.com/invite?code=abc&team=1' },
      })
      expect(payload.p).toEqual({ link: 'https://app.example.com/invite?code=[REDACTED]&team=1' })
    })

    it('leaves out the core identity fields in every spelling', () => {
      const payload = buildEventPayload({
        ...base,
        properties: {
          userId: 'u_1',
          user_id: 'u_2',
          'User-ID': 'u_3',
          anonymousId: 'anon',
          email: 'alice@example.com',
          EMAIL: 'bob@example.com',
          plan: 'pro',
          username_length: 5,
        },
      })
      expect(payload.p).toEqual({ plan: 'pro', username_length: 5 })
    })

    it('sends nested values as JSON text and keeps scalars as they are', () => {
      const payload = buildEventPayload({
        ...base,
        properties: {
          cart: { items: 2, skus: ['a', 'b'] },
          tags: ['x', 'y'],
          count: 0,
          price: 9.5,
          paid: false,
          label: 'ok',
          when: new Date('2026-01-02T03:04:05.000Z'),
          big: 12n,
        },
      })
      expect(payload.p).toEqual({
        cart: '{"items":2,"skus":["a","b"]}',
        tags: '["x","y"]',
        count: 0,
        price: 9.5,
        paid: false,
        label: 'ok',
        when: '2026-01-02T03:04:05.000Z',
        big: '12',
      })
    })

    it('leaves out blank, missing and non-finite values', () => {
      const payload = buildEventPayload({
        ...base,
        properties: {
          empty: '',
          spaces: '   ',
          nothing: null,
          missing: undefined,
          nan: Number.NaN,
          infinite: Number.POSITIVE_INFINITY,
          fn: () => 1,
          symbol: Symbol('s'),
          kept: 'yes',
        },
      })
      expect(payload.p).toEqual({ kept: 'yes' })
    })

    it('omits p entirely when no property is left', () => {
      expect(buildEventPayload({ ...base, properties: { empty: '' } })).not.toHaveProperty('p')
      expect(buildEventPayload({ ...base, properties: {} })).not.toHaveProperty('p')
    })

    it('leaves out a property whose value has a reference cycle', () => {
      const cyclic: Record<string, unknown> = { a: 1 }
      cyclic.self = cyclic
      const payload = buildEventPayload({ ...base, properties: { cyclic, ok: 'yes' } })
      expect(payload.p).toEqual({ ok: 'yes' })
    })

    it(`keeps only the first ${PLAUSIBLE_MAX_PROPS} sendable properties`, () => {
      const properties: Record<string, unknown> = { skipped: null }
      for (let index = 0; index < PLAUSIBLE_MAX_PROPS + 5; index++) properties[`k${index}`] = index
      const payload = buildEventPayload({ ...base, properties })
      const names = Object.keys(payload.p ?? {})
      expect(names).toHaveLength(PLAUSIBLE_MAX_PROPS)
      expect(names[0]).toBe('k0')
      expect(names.at(-1)).toBe(`k${PLAUSIBLE_MAX_PROPS - 1}`)
    })

    it('leaves out blank names and names over the byte limit', () => {
      const atLimit = 'n'.repeat(PLAUSIBLE_MAX_PROP_KEY_BYTES)
      const overLimit = 'é'.repeat(PLAUSIBLE_MAX_PROP_KEY_BYTES / 2 + 1)
      const payload = buildEventPayload({
        ...base,
        properties: { '': 'blank', '  ': 'spaces', [atLimit]: 'kept', [overLimit]: 'dropped' },
      })
      expect(payload.p).toEqual({ [atLimit]: 'kept' })
    })

    it('cuts long values to the byte limit without splitting a character', () => {
      const twoByte = 'é'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES)
      const odd = `a${'é'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES)}`
      const emoji = `${'a'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES - 2)}😀`
      const exact = 'z'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES)
      const payload = buildEventPayload({ ...base, properties: { twoByte, odd, emoji, exact } })
      expect(payload.p?.twoByte).toBe('é'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES / 2))
      expect(payload.p?.odd).toBe(`a${'é'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES / 2 - 1)}`)
      expect(payload.p?.emoji).toBe('a'.repeat(PLAUSIBLE_MAX_PROP_VALUE_BYTES - 2))
      expect(payload.p?.exact).toBe(exact)
      for (const value of Object.values(payload.p ?? {})) {
        expect(bytes(String(value))).toBeLessThanOrEqual(PLAUSIBLE_MAX_PROP_VALUE_BYTES)
      }
    })

    it('does not mutate the caller properties', () => {
      const properties = { token: 'tok', nested: { password: 'p' } }
      buildEventPayload({ ...base, properties })
      expect(properties).toEqual({ token: 'tok', nested: { password: 'p' } })
    })
  })

  describe('revenue', () => {
    it('sends valid revenue as $', () => {
      expect(buildEventPayload({ ...base, revenue: { currency: 'usd', amount: 49.99 } }).$).toEqual(
        { currency: 'USD', amount: 49.99 },
      )
    })

    it('leaves out invalid revenue', () => {
      expect(
        buildEventPayload({ ...base, revenue: { currency: 'dollars', amount: 5 } }),
      ).not.toHaveProperty('$')
    })
  })
})

describe('toRevenue', () => {
  it('accepts a number or a decimal string with an ISO 4217 code', () => {
    expect(toRevenue({ currency: 'EUR', amount: 1322.22 })).toEqual({
      currency: 'EUR',
      amount: 1322.22,
    })
    expect(toRevenue({ currency: ' eur ', amount: ' 1322.22 ' })).toEqual({
      currency: 'EUR',
      amount: '1322.22',
    })
    expect(toRevenue({ currency: 'JPY', amount: '500' })).toEqual({
      currency: 'JPY',
      amount: '500',
    })
    expect(toRevenue({ currency: 'USD', amount: -5.5 })).toEqual({ currency: 'USD', amount: -5.5 })
    expect(toRevenue({ currency: 'USD', amount: 0 })).toEqual({ currency: 'USD', amount: 0 })
  })

  it.each([
    ['a missing value', undefined],
    ['null', null],
    ['a number', 49.99],
    ['a string', '49.99 USD'],
    ['a two-letter code', { currency: 'US', amount: 1 }],
    ['a word for a code', { currency: 'dollars', amount: 1 }],
    ['a code with a digit', { currency: 'US1', amount: 1 }],
    ['a missing currency', { amount: 1 }],
    ['a numeric currency', { currency: 840, amount: 1 }],
    ['NaN', { currency: 'USD', amount: Number.NaN }],
    ['Infinity', { currency: 'USD', amount: Number.POSITIVE_INFINITY }],
    ['a thousands separator', { currency: 'USD', amount: '1,322.22' }],
    ['a word for an amount', { currency: 'USD', amount: 'ten' }],
    ['an empty amount', { currency: 'USD', amount: '' }],
    ['a missing amount', { currency: 'USD' }],
  ])('rejects %s', (_label, value) => {
    expect(toRevenue(value)).toBeUndefined()
  })
})

describe('normalizeDomain', () => {
  it('cleans a domain the way Plausible cleans a new site', () => {
    expect(normalizeDomain('example.com')).toBe('example.com')
    expect(normalizeDomain('https://Example.com/')).toBe('example.com')
    expect(normalizeDomain('  HTTP://example.com//  ')).toBe('example.com')
  })

  it('cleans every entry of a list and drops blank ones', () => {
    expect(normalizeDomain(' a.com , https://B.com/ ,, ')).toBe('a.com,b.com')
  })

  it('keeps non-ASCII letters and a subfolder site as Plausible stores them', () => {
    expect(normalizeDomain('münchen.de')).toBe('münchen.de')
    expect(normalizeDomain('example.com/blog')).toBe('example.com/blog')
  })

  it('returns an empty string when nothing usable is left', () => {
    expect(normalizeDomain('')).toBe('')
    expect(normalizeDomain('   ')).toBe('')
    expect(normalizeDomain(' , https:// ')).toBe('')
  })
})
