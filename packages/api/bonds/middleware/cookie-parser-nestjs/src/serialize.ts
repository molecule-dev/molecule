import { createHmac, timingSafeEqual } from 'node:crypto'

import { stringifySetCookie } from 'cookie'

import type { CookieOptions } from './types.js'

/**
 * Signs a cookie value with HMAC-SHA256 in Express's `s:<value>.<mac>` format.
 * @param value - Unsigned cookie contents.
 * @param secret - Server-side signing secret.
 * @returns The signed cookie string prefixed with `s:`.
 */
export function signCookie(value: string, secret: string): string {
  const mac = createHmac('sha256', secret).update(value).digest('base64').slice(0, -1)
  return `s:${value}.${mac}`
}

/**
 * Verifies an Express-formatted signed cookie (`<value>.<mac>`, after stripping `s:`)
 * against one or more signing secrets using constant-time comparison.
 * @param signed - The signed payload without the leading `s:` prefix.
 * @param secrets - Server-side signing secrets to verify against.
 * @returns The original unsigned value when valid, or `false` if verification fails.
 */
export function unsignCookie(signed: string, secrets: readonly string[]): string | false {
  const split = signed.lastIndexOf('.')
  if (split < 0) return false
  const value = signed.slice(0, split)
  const mac = signed.slice(split + 1)
  if (!/^[A-Za-z0-9+/]{43}$/.test(mac)) return false
  const provided = Buffer.from(mac, 'utf8')
  for (const secret of secrets) {
    const expected = Buffer.from(
      createHmac('sha256', secret).update(value).digest('base64').slice(0, -1),
      'utf8',
    )
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return value
    }
  }
  return false
}

/**
 * Formats a `Set-Cookie` header value with Express-compatible signing and attributes.
 * @param name - Cookie name.
 * @param value - Unsigned cookie value.
 * @param options - Cookie attributes (with `maxAge` in milliseconds).
 * @param secret - Server-side signing secret when `options.signed` is true.
 * @returns A formatted `Set-Cookie` header string.
 */
export function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions,
  secret?: string,
): string {
  const { maxAge, encode, signed, ...attributes } = options
  let wireValue = value
  if (signed) {
    if (!secret) throw new Error('Signed cookies require a configured cookie signing secret.')
    wireValue = signCookie(value, secret)
  }
  return stringifySetCookie(
    {
      path: '/',
      ...attributes,
      name,
      value: wireValue,
      ...(maxAge === undefined
        ? {}
        : { maxAge: Math.floor(maxAge / 1000), expires: new Date(Date.now() + maxAge) }),
    },
    { encode: encode ?? encodeURIComponent },
  )
}
