/**
 * Express cookie parser implementation.
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import type { CookieParseOptions, Middleware } from '@molecule/api-middleware-cookie-parser'

interface CookieRequest {
  headers: { cookie?: string }
  secret?: string
  cookies?: Record<string, unknown>
  signedCookies?: Record<string, unknown>
}

/** Express signs the entire value with HMAC-SHA256 and appends the unpadded base64 MAC. */
function unsign(signed: string, secrets: readonly string[]): string | false {
  const split = signed.lastIndexOf('.')
  if (split < 0) return false
  const value = signed.slice(0, split)
  const signature = Buffer.from(signed.slice(split + 1))
  if (signature.length !== 43) return false
  for (const secret of secrets) {
    const mac = createHmac('sha256', secret).update(value).digest('base64').slice(0, -1)
    if (timingSafeEqual(signature, Buffer.from(mac))) return value
  }
  return false
}

/** Apply Express's JSON cookie convention after signature verification. */
function jsonCookie(value: string | false): unknown {
  if (value === false || !value.startsWith('j:')) return value
  try {
    // cookie-parser leaves falsy JSON scalars as their original cookie strings.
    return JSON.parse(value.slice(2)) || value
  } catch (_error) {
    // A literal cookie may begin with j: without containing JSON.
    return value
  }
}

/**
 * Factory for creating cookie parser middleware with a signing secret and custom options.
 * @param secret - A string or array of strings used to sign/unsign cookies. If provided, signed cookies are available on `req.signedCookies`.
 * @param options - Custom decoder for cookie values (defaults to decodeURIComponent).
 * @returns A `Middleware` that parses cookies with the specified secret and options.
 */
export const cookieParserFactory = (
  secret?: string | string[],
  options?: CookieParseOptions,
): Middleware => {
  const secrets = secret === undefined ? [] : Array.isArray(secret) ? [...secret] : [secret]
  if (secret !== undefined && (!secrets.length || secrets.some((key) => !key))) {
    throw new TypeError('Cookie signing secrets must be nonempty')
  }
  const decode = options?.decode ?? decodeURIComponent
  return (request, _res, next) => {
    const req = request as CookieRequest
    if (req.cookies) return next()
    const cookies: Record<string, unknown> = Object.create(null)
    const signedCookies: Record<string, unknown> = Object.create(null)
    req.cookies = cookies
    req.signedCookies = signedCookies
    req.secret = secrets[0]
    for (const pair of req.headers.cookie?.split(';') ?? []) {
      const equals = pair.indexOf('=')
      if (equals < 0) continue
      const name = pair.slice(0, equals).replace(/^[ \t]+|[ \t]+$/g, '')
      if (Object.hasOwn(cookies, name) || Object.hasOwn(signedCookies, name)) continue
      let value = pair.slice(equals + 1).replace(/^[ \t]+|[ \t]+$/g, '')
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
      try {
        value = decode(value)
      } catch (_error) {
        // Preserve the wire value when it cannot be decoded, as Express does.
      }
      if (secrets.length && value.startsWith('s:')) {
        signedCookies[name] = jsonCookie(unsign(value.slice(2), secrets))
      } else {
        cookies[name] = jsonCookie(value)
      }
    }
    next()
  }
}

/** The default Express middleware that populates `req.cookies`. */
export const provider: Middleware = cookieParserFactory()
