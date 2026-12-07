import { stringifySetCookie } from 'cookie'

import type { CookieOptions } from './types.js'

const encoder = new TextEncoder()

/**
 * Imports an Express cookie signing secret as a Web Crypto HMAC key.
 * @param secret - A server-side signing secret.
 * @returns The key used for SHA-256 signing and verification.
 */
export function importCookieKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

/**
 * Verifies one unpadded base64 signature in Express's cookie-signature format.
 * @param value - The unsigned cookie contents.
 * @param signature - SHA-256 HMAC in canonical unpadded base64.
 * @param key - Imported HMAC key.
 * @returns Whether the signature matches.
 */
export async function verifyCookie(
  value: string,
  signature: string,
  key: CryptoKey,
): Promise<boolean> {
  if (!/^[A-Za-z0-9+/]{43}$/.test(signature)) return false
  const decoded = atob(signature + '=')
  if (btoa(decoded).slice(0, -1) !== signature) return false
  return crypto.subtle.verify(
    'HMAC',
    key,
    Uint8Array.from(decoded, (char) => char.charCodeAt(0)),
    encoder.encode(value),
  )
}

/**
 * Formats a response cookie with Express-compatible signing and attributes.
 * @param name - Cookie name.
 * @param value - Unsigned cookie value.
 * @param options - Cookie attributes.
 * @param key - HMAC key when signed cookies are enabled.
 * @returns A Set-Cookie header value.
 */
export async function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions,
  key?: CryptoKey,
): Promise<string> {
  const { maxAge, encode, signed, ...attributes } = options
  if (signed) {
    if (!key) throw new Error('Signed cookies require a configured cookie signing secret.')
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)))
    value = `s:${value}.${btoa(String.fromCharCode(...mac)).slice(0, -1)}`
  }
  return stringifySetCookie(
    {
      path: '/',
      ...attributes,
      name,
      value,
      ...(maxAge === undefined
        ? {}
        : { maxAge: Math.floor(maxAge / 1000), expires: new Date(Date.now() + maxAge) }),
    },
    { encode: encode ?? encodeURIComponent },
  )
}
