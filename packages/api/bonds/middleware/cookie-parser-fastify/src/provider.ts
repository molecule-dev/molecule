import { parseCookie } from 'cookie'

import type { CookieParserFactory, Middleware } from '@molecule/api-middleware-cookie-parser'

import { unsignCookie } from './serialize.js'

interface CookieRequest {
  headers?: { cookie?: string | string[] }
  secret?: string
  cookies?: Record<string, unknown>
  signedCookies?: Record<string, unknown>
}

/** Decodes Express's JSON cookie convention while preserving ordinary strings. */
function jsonCookie(value: string): unknown {
  if (!value.startsWith('j:')) return value
  try {
    return JSON.parse(value.slice(2)) || value
  } catch (_error) {
    // Plain string values starting with j: are still valid cookies.
    return value
  }
}

/**
 * Creates Fastify-compatible cookie parser middleware supporting unsigned and HMAC-signed cookies.
 * @param secret - Optional signing secret(s) used to verify `s:` cookies and sign response cookies.
 * @param options - Optional custom value decoder.
 * @returns Middleware that populates `req.cookies`, `req.signedCookies`, and `req.secret`.
 */
export const cookieParserFactory: CookieParserFactory = (secret, options) => {
  const secrets = secret === undefined ? [] : Array.isArray(secret) ? [...secret] : [secret]
  if (secret !== undefined && (!secrets.length || secrets.some((key) => !key))) {
    throw new TypeError('Cookie signing secrets must be nonempty.')
  }
  return (request, _res, next) => {
    const req = request as CookieRequest
    if (req.cookies) {
      next()
      return
    }
    const cookies: Record<string, unknown> = Object.create(null)
    const signedCookies: Record<string, unknown> = Object.create(null)
    req.cookies = cookies
    req.signedCookies = signedCookies
    req.secret = secrets[0]

    const header = req.headers?.cookie
    const cookieHeader = Array.isArray(header) ? header.join('; ') : (header ?? '')
    for (const [name, value] of Object.entries(
      parseCookie(cookieHeader, { decode: options?.decode }),
    )) {
      if (value === undefined) continue
      if (secrets.length && value.startsWith('s:')) {
        const verified = unsignCookie(value.slice(2), secrets)
        signedCookies[name] = verified === false ? false : jsonCookie(verified)
      } else {
        cookies[name] = jsonCookie(value)
      }
    }
    next()
  }
}

/** The default parser for unsigned cookies. */
export const provider: Middleware = cookieParserFactory()
