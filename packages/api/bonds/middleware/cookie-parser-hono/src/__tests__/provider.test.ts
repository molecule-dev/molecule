import { createHmac } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Middleware } from '@molecule/api-middleware-cookie-parser'

import {
  cookieParserFactory,
  importCookieKey,
  provider,
  serializeCookie,
  verifyCookie,
} from '../index.js'

const SECRET = '0123456789abcdef0123456789abcdef'
const OLD_SECRET = 'old-secret-value-0000000000000000'

interface CookieRequest {
  headers: { cookie?: string }
  cookies?: Record<string, unknown>
  signedCookies?: Record<string, unknown>
  cookieKey?: CryptoKey
}

/** The signature Express's cookie-signature writes: unpadded base64 HMAC-SHA256. */
function mac(value: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(value).digest('base64').slice(0, -1)
}

/** A signed cookie value as a browser sends it back. */
function signedWire(value: string, secret = SECRET): string {
  return encodeURIComponent(`s:${value}.${mac(value, secret)}`)
}

async function parse(
  middleware: Middleware,
  cookie?: string,
  initial: Partial<CookieRequest> = {},
) {
  const request: CookieRequest = { headers: cookie === undefined ? {} : { cookie }, ...initial }
  const next = vi.fn<(error?: unknown) => void>()
  await Promise.resolve(middleware(request, {}, next))
  return { request, next }
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('@molecule/api-middleware-cookie-parser-hono parsing', () => {
  it('parses a single cookie and continues once', async () => {
    const { request, next } = await parse(provider, 'token=abc123')

    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith()
    expect(request.cookies).toEqual({ token: 'abc123' })
    expect(request.signedCookies).toEqual({})
  })

  it('parses several cookies, trimming the spaces around each pair', async () => {
    const { request } = await parse(provider, 'a=1;b=2;   theme=dark ; last=z')

    expect(request.cookies).toEqual({ a: '1', b: '2', theme: 'dark', last: 'z' })
  })

  it('URL-decodes values', async () => {
    const { request } = await parse(provider, 'name=Ada%20Lovelace; email=ada%40example.test')

    expect(request.cookies).toEqual({ name: 'Ada Lovelace', email: 'ada@example.test' })
  })

  it('keeps a value with malformed percent-encoding as it was sent', async () => {
    const { request, next } = await parse(provider, 'bad=%E0%A4%A; ok=1')

    expect(next).toHaveBeenCalledWith()
    expect(request.cookies).toEqual({ bad: '%E0%A4%A', ok: '1' })
  })

  it('keeps equals signs inside a value', async () => {
    const { request } = await parse(provider, 'token=abc=def==; pair=k=v')

    expect(request.cookies).toEqual({ token: 'abc=def==', pair: 'k=v' })
  })

  it('keeps the first of two cookies with the same name', async () => {
    const { request } = await parse(provider, 'id=first; id=second')

    expect(request.cookies).toEqual({ id: 'first' })
  })

  it('sets empty prototype-free maps when there is no Cookie header', async () => {
    const { request, next } = await parse(provider)

    expect(next).toHaveBeenCalledTimes(1)
    expect(request.cookies).toEqual({})
    expect(request.signedCookies).toEqual({})
    expect(Object.getPrototypeOf(request.cookies)).toBeNull()
    expect(Object.getPrototypeOf(request.signedCookies)).toBeNull()
    expect(request.cookieKey).toBeUndefined()
  })

  it('stores a cookie named __proto__ as data without touching any prototype', async () => {
    const { request } = await parse(provider, '__proto__=polluted; safe=1')

    expect(Object.keys(request.cookies ?? {}).sort()).toEqual(['__proto__', 'safe'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('decodes JSON cookies and leaves other j: values as strings', async () => {
    const { request } = await parse(
      provider,
      `prefs=${encodeURIComponent('j:{"theme":"dark","size":2}')}; plain=j:not-json; nothing=j:null`,
    )

    expect(request.cookies).toEqual({
      prefs: { theme: 'dark', size: 2 },
      plain: 'j:not-json',
      nothing: 'j:null',
    })
  })

  it('leaves a request that already has cookies untouched', async () => {
    const existing = { kept: 'yes' }

    const { request, next } = await parse(provider, 'other=1', { cookies: existing })

    expect(next).toHaveBeenCalledTimes(1)
    expect(request.cookies).toBe(existing)
    expect(request.signedCookies).toBeUndefined()
  })

  it('applies a custom decoder', async () => {
    const parser = cookieParserFactory(undefined, { decode: (value) => value.toUpperCase() })

    const { request } = await parse(parser, 'a=x%20y; b=z')

    expect(request.cookies).toEqual({ a: 'X%20Y', b: 'Z' })
  })
})

describe('@molecule/api-middleware-cookie-parser-hono signed cookies', () => {
  it('verifies Express-format signatures and separates signed from plain cookies', async () => {
    const parser = cookieParserFactory(SECRET)

    const { request } = await parse(parser, `sid=${signedWire('user-42')}; theme=dark`)

    expect(request.signedCookies).toEqual({ sid: 'user-42' })
    expect(request.cookies).toEqual({ theme: 'dark' })
    expect(request.cookieKey).toBeDefined()
  })

  it('marks a tampered value or signature as false and never exposes it', async () => {
    const parser = cookieParserFactory(SECRET)
    const forgedValue = encodeURIComponent(`s:user-1.${mac('user-42')}`)
    const forgedMac = encodeURIComponent(`s:user-42.${mac('user-42', 'another-secret')}`)

    const { request } = await parse(parser, `a=${forgedValue}; b=${forgedMac}; c=s:no-signature`)

    expect(request.signedCookies).toEqual({ a: false, b: false, c: false })
    expect(request.cookies).toEqual({})
  })

  it('decodes a signed JSON cookie after verifying it', async () => {
    const parser = cookieParserFactory(SECRET)

    const { request } = await parse(parser, `cart=${signedWire('j:{"items":3}')}`)

    expect(request.signedCookies).toEqual({ cart: { items: 3 } })
  })

  it('treats s: values as plain cookies when no secret is configured', async () => {
    const { request } = await parse(provider, `sid=${signedWire('user-42')}`)

    expect(request.cookies).toEqual({ sid: `s:user-42.${mac('user-42')}` })
    expect(request.signedCookies).toEqual({})
    expect(request.cookieKey).toBeUndefined()
  })

  it('accepts cookies signed with a rotated-out secret and signs with the first', async () => {
    const parser = cookieParserFactory([SECRET, OLD_SECRET])

    const { request } = await parse(
      parser,
      `old=${signedWire('legacy', OLD_SECRET)}; current=${signedWire('fresh')}`,
    )

    expect(request.signedCookies).toEqual({ old: 'legacy', current: 'fresh' })
    const header = await serializeCookie('next', 'value', { signed: true }, request.cookieKey)
    expect(header).toContain(`next=${signedWire('value', SECRET)}`)
  })

  it('rejects a cookie signed with a secret that is not configured', async () => {
    const parser = cookieParserFactory([SECRET])

    const { request } = await parse(parser, `old=${signedWire('legacy', OLD_SECRET)}`)

    expect(request.signedCookies).toEqual({ old: false })
  })

  it.each([
    ['an empty string', ''],
    ['an empty list', []],
    ['a list containing an empty secret', [SECRET, '']],
  ])('refuses %s as the signing secret', (_label, secret) => {
    expect(() => cookieParserFactory(secret)).toThrow(
      new TypeError('Cookie signing secrets must be nonempty.'),
    )
  })
})

describe('@molecule/api-middleware-cookie-parser-hono verifyCookie', () => {
  it('accepts only the exact canonical signature', async () => {
    const key = await importCookieKey(SECRET)
    const signature = mac('molecule')

    await expect(verifyCookie('molecule', signature, key)).resolves.toBe(true)
    await expect(verifyCookie('molecules', signature, key)).resolves.toBe(false)
    await expect(verifyCookie('molecule', `${signature}=`, key)).resolves.toBe(false)
    await expect(verifyCookie('molecule', signature.slice(0, -1), key)).resolves.toBe(false)
    await expect(verifyCookie('molecule', '', key)).resolves.toBe(false)
    await expect(verifyCookie('molecule', '!'.repeat(43), key)).resolves.toBe(false)
  })

  it('rejects a signature made with another key', async () => {
    const key = await importCookieKey(SECRET)

    await expect(verifyCookie('molecule', mac('molecule', OLD_SECRET), key)).resolves.toBe(false)
  })
})

describe('@molecule/api-middleware-cookie-parser-hono serializeCookie', () => {
  it('defaults the path to / and URL-encodes the value', async () => {
    await expect(serializeCookie('greeting', 'hello world;', {})).resolves.toBe(
      'greeting=hello%20world%3B; Path=/',
    )
  })

  it('writes the attributes it is given', async () => {
    const header = await serializeCookie('token', 'abc', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      domain: 'example.test',
      path: '/api',
    })

    expect(header.startsWith('token=abc')).toBe(true)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('Secure')
    expect(header).toContain('SameSite=Lax')
    expect(header).toContain('Domain=example.test')
    expect(header).toContain('Path=/api')
    expect(header).not.toContain('Max-Age')
  })

  it('converts a millisecond maxAge to whole seconds and a matching expiry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    try {
      const header = await serializeCookie('token', 'abc', { maxAge: 90_500 })

      expect(header).toContain('Max-Age=90')
      expect(header).toContain('Expires=Tue, 01 Jan 2030 00:01:30 GMT')
    } finally {
      vi.useRealTimers()
    }
  })

  it('signs in the format the parser and Express verify', async () => {
    const key = await importCookieKey(SECRET)

    const header = await serializeCookie('proof', 'molecule', { signed: true, httpOnly: true }, key)

    expect(header).toContain(`proof=${signedWire('molecule')}`)
    const { request } = await parse(cookieParserFactory(SECRET), header.split(';')[0])
    expect(request.signedCookies).toEqual({ proof: 'molecule' })
  })

  it('refuses to sign without a key', async () => {
    await expect(serializeCookie('proof', 'molecule', { signed: true })).rejects.toThrow(
      'Signed cookies require a configured cookie signing secret.',
    )
  })

  it('uses a custom encoder for the value', async () => {
    await expect(
      serializeCookie('raw', 'a-b', { encode: (value) => value.toUpperCase() }),
    ).resolves.toBe('raw=A-B; Path=/')
  })
})
