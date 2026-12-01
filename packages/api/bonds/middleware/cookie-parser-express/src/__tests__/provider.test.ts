import { createHmac, timingSafeEqual } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type { Middleware } from '@molecule/api-middleware-cookie-parser'

import { cookieParserFactory, provider } from '../provider.js'

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<{ timingSafeEqual: typeof timingSafeEqual }>()
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) }
})

function parse(middleware: Middleware, cookie?: string) {
  const req = {
    headers: { cookie },
    cookies: undefined,
    signedCookies: undefined,
    secret: undefined,
  }
  const next = vi.fn()
  middleware(req, {}, next)
  expect(next).toHaveBeenCalledOnce()
  return req
}

function signed(value: string, key: string): string {
  const mac = createHmac('sha256', key).update(value).digest('base64').replace(/=+$/, '')
  return encodeURIComponent(`s:${value}.${mac}`)
}

describe('Express-compatible cookies', () => {
  it('creates empty cookie dictionaries and leaves previously parsed requests alone', () => {
    const req = parse(provider)
    expect(req.cookies).toEqual({})
    expect(req.signedCookies).toEqual({})
    const first = req.cookies
    cookieParserFactory('another')(req, {}, vi.fn())
    expect(req.cookies).toBe(first)
    expect(req.secret).toBeUndefined()
  })

  it('uses the first value, preserves embedded equals, and applies the configured decoder', () => {
    const parser = cookieParserFactory(undefined, { decode: (s) => s.toUpperCase() })
    expect(parse(parser, 'ignored; name = "first=value"; name=other').cookies).toEqual({
      name: 'FIRST=VALUE',
    })
    expect(parse(provider, 'bad=%GG; plain=s:value; encoded=some%20text').cookies).toEqual({
      bad: '%GG',
      plain: 's:value',
      encoded: 'some text',
    })
  })

  it('verifies rotated Express signatures before decoding signed JSON', () => {
    vi.mocked(timingSafeEqual).mockClear()
    const req = parse(
      cookieParserFactory(['new', 'old']),
      [
        `older=${signed('value.with.dots', 'old')}`,
        `newer=${signed('j:{"id":1}', 'new')}`,
        `invalid=${signed('value', 'different')}`,
        'malformed=s:missing',
        'plain=j:%7B%22ok%22%3Atrue%7D',
        'literal=j:false',
      ].join('; '),
    )
    expect(req.secret).toBe('new')
    expect(req.signedCookies).toEqual({
      older: 'value.with.dots',
      newer: { id: 1 },
      invalid: false,
      malformed: false,
    })
    expect(req.cookies).toEqual({ plain: { ok: true }, literal: 'j:false' })
    expect(timingSafeEqual).toHaveBeenCalled()
  })

  it('treats prototype names as data in unsigned and signed cookies', () => {
    const req = parse(
      cookieParserFactory('key'),
      `constructor=unsigned; __proto__=${signed('ok', 'key')}`,
    )
    expect(Object.getPrototypeOf(req.cookies!)).toBeNull()
    expect(Object.getPrototypeOf(req.signedCookies!)).toBeNull()
    expect(req.cookies).toEqual({ constructor: 'unsigned' })
    expect(req.signedCookies).toEqual({ ['__proto__']: 'ok' })
  })

  it('refuses an empty signing key, including a key in the rotation list', () => {
    for (const keys of ['', [], ['new', '']]) {
      expect(() => cookieParserFactory(keys)).toThrow('nonempty')
    }
  })
})
