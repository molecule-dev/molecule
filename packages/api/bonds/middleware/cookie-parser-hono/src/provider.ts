import { parseCookie } from 'cookie'

import type { CookieParserFactory, Middleware } from '@molecule/api-middleware-cookie-parser'

import { importCookieKey, verifyCookie } from './serialize.js'

interface CookieRequest {
  headers: { cookie?: string }
  cookieKey?: CryptoKey
  cookies?: Record<string, unknown>
  signedCookies?: Record<string, unknown>
}

/** Decodes Express’s JSON cookie convention while preserving ordinary strings. */
function jsonCookie(value: string): unknown {
  if (!value.startsWith('j:')) return value
  try {
    return JSON.parse(value.slice(2)) || value
  } catch (_error) {
    // Strings starting with j: can also be plain cookies.
    return value
  }
}

/** Parses ordinary and signed cookies using the Express signing format. */
export const cookieParserFactory: CookieParserFactory = (secret, options) => {
  const secrets = secret === undefined ? [] : Array.isArray(secret) ? [...secret] : [secret]
  if (secret !== undefined && (!secrets.length || secrets.some((key) => !key))) {
    throw new TypeError('Cookie signing secrets must be nonempty.')
  }
  return async (request, _res, next) => {
    const req = request as CookieRequest
    if (req.cookies) return next()
    const keys = await Promise.all(secrets.map(importCookieKey))
    const cookies: Record<string, unknown> = Object.create(null)
    const signedCookies: Record<string, unknown> = Object.create(null)
    req.cookies = cookies
    req.signedCookies = signedCookies
    req.cookieKey = keys[0]

    for (const [name, value] of Object.entries(
      parseCookie(req.headers.cookie ?? '', { decode: options?.decode }),
    )) {
      if (value === undefined) continue
      if (keys.length && value.startsWith('s:')) {
        const separator = value.lastIndexOf('.')
        const unsigned = value.slice(2, separator)
        const mac = value.slice(separator + 1)
        signedCookies[name] = false
        if (separator < 2) continue
        for (const key of keys) {
          if (await verifyCookie(unsigned, mac, key)) {
            signedCookies[name] = jsonCookie(unsigned)
            break
          }
        }
      } else {
        cookies[name] = jsonCookie(value)
      }
    }
    next()
  }
}

/** The default parser for unsigned cookies. */
export const provider: Middleware = cookieParserFactory()
