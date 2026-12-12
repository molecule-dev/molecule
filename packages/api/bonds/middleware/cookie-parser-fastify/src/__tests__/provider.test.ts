import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  cookieParserFactory,
  provider,
  serializeCookie,
  signCookie,
  unsignCookie,
} from '../index.js'

describe('@molecule/api-middleware-cookie-parser-fastify', () => {
  it('parses unsigned and JSON cookies', () => {
    const req: {
      headers: { cookie: string }
      cookies?: Record<string, unknown>
      signedCookies?: Record<string, unknown>
    } = {
      headers: {
        cookie: 'token=abc123; prefs=j%3A%7B%22theme%22%3A%22dark%22%7D; plain=j:not-json',
      },
    }
    let nextCalled = false
    provider(req, {}, () => {
      nextCalled = true
    })
    expect(nextCalled).toBe(true)
    expect(req.cookies).toEqual({
      token: 'abc123',
      prefs: { theme: 'dark' },
      plain: 'j:not-json',
    })
    expect(req.signedCookies).toEqual({})
  })

  it('signs and verifies cookies in Express HMAC wire format and rejects tampering', () => {
    const secret = '0123456789abcdef0123456789abcdef'
    const mac = createHmac('sha256', secret).update('molecule').digest('base64').slice(0, -1)
    expect(signCookie('molecule', secret)).toBe(`s:molecule.${mac}`)

    const setCookie = serializeCookie(
      'proof',
      'molecule',
      { signed: true, httpOnly: true, sameSite: 'lax', maxAge: 60_000 },
      secret,
    )
    expect(setCookie).toContain(`proof=${encodeURIComponent(`s:molecule.${mac}`)}`)
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Max-Age=60')
    expect(setCookie).toContain('Path=/')

    const wirePair = setCookie.split(';')[0]
    const parser = cookieParserFactory(secret)
    const validReq: {
      headers: { cookie: string }
      cookies?: Record<string, unknown>
      signedCookies?: Record<string, unknown>
      secret?: string
    } = { headers: { cookie: wirePair } }
    parser(validReq, {}, () => {})
    expect(validReq.signedCookies).toEqual({ proof: 'molecule' })
    expect(validReq.secret).toBe(secret)

    const tamperedReq: {
      headers: { cookie: string }
      signedCookies?: Record<string, unknown>
    } = { headers: { cookie: `${wirePair}x` } }
    parser(tamperedReq, {}, () => {})
    expect(tamperedReq.signedCookies).toEqual({ proof: false })
  })

  it('supports key rotation and refuses empty secrets', () => {
    const oldSecret = 'old-secret-value-0000000000000000'
    const newSecret = 'new-secret-value-1111111111111111'
    const signedWithOld = signCookie('session-42', oldSecret).slice(2)
    expect(unsignCookie(signedWithOld, [newSecret, oldSecret])).toBe('session-42')
    expect(unsignCookie(signedWithOld, [newSecret])).toBe(false)
    expect(() => cookieParserFactory('')).toThrow(TypeError)
    expect(() => cookieParserFactory([])).toThrow(TypeError)
    expect(() => serializeCookie('a', 'b', { signed: true })).toThrow(
      'Signed cookies require a configured cookie signing secret.',
    )
  })
})
