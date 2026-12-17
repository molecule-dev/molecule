/**
 * Shared input validation every short-links bond applies before it stores
 * anything: target URLs (open-redirect / XSS defense) and short codes.
 *
 * @module
 */

import { ShortLinkError } from './errors.js'

/** Format every short code must match: 3 to 64 letters, digits, `_` or `-`. */
export const SHORT_LINK_CODE_PATTERN = /^[A-Za-z0-9_-]{3,64}$/

/** Longest accepted target URL, in characters of its normalized form. */
export const MAX_TARGET_URL_LENGTH = 2048

/** The only URL schemes a short link may redirect to. */
export const ALLOWED_TARGET_PROTOCOLS: readonly string[] = ['http:', 'https:']

/**
 * Codes that are refused (case-insensitively) as custom short codes because
 * they collide with routes an app usually serves beside its short links.
 */
export const RESERVED_SHORT_LINK_CODES: readonly string[] = [
  'account',
  'admin',
  'api',
  'app',
  'assets',
  'auth',
  'callback',
  'dashboard',
  'docs',
  'favicon',
  'graphql',
  'health',
  'healthz',
  'help',
  'login',
  'logout',
  'metrics',
  'oauth',
  'public',
  'register',
  'robots',
  'settings',
  'signin',
  'signout',
  'signup',
  'sitemap',
  'static',
  'status',
  'support',
  'webhooks',
  'well-known',
  'www',
]

/** Whitespace, control, format (zero-width, bidi override) and line/paragraph separators. */
const FORBIDDEN_URL_CHARACTERS = /[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/**
 * Checks whether a code has the short-code format (`SHORT_LINK_CODE_PATTERN`).
 * It does not check reserved words.
 *
 * @param code - The candidate code.
 * @returns `true` when `code` is a string matching the format.
 */
export const isShortLinkCodeFormat = (code: unknown): code is string => {
  return typeof code === 'string' && SHORT_LINK_CODE_PATTERN.test(code)
}

/**
 * Checks whether a code is a reserved route word (case-insensitive).
 *
 * @param code - The candidate code.
 * @param extraReserved - Additional reserved words (compared case-insensitively).
 * @returns `true` when the code is reserved.
 */
export const isReservedShortLinkCode = (
  code: string,
  extraReserved: readonly string[] = [],
): boolean => {
  const lower = code.toLowerCase()
  return (
    RESERVED_SHORT_LINK_CODES.includes(lower) ||
    extraReserved.some((word) => word.toLowerCase() === lower)
  )
}

/**
 * Validates a custom short code.
 *
 * @param code - The candidate code.
 * @param extraReserved - Additional reserved words beyond `RESERVED_SHORT_LINK_CODES`.
 * @returns The code, unchanged.
 * @throws {ShortLinkError} `invalid_code` when the format is wrong, `reserved_code` when reserved.
 */
export const validateShortLinkCode = (
  code: unknown,
  extraReserved: readonly string[] = [],
): string => {
  if (!isShortLinkCodeFormat(code)) {
    throw new ShortLinkError(
      'invalid_code',
      'A short code must be 3 to 64 characters: letters, digits, "_" or "-".',
    )
  }
  if (isReservedShortLinkCode(code, extraReserved)) {
    throw new ShortLinkError('reserved_code', `The short code "${code}" is reserved.`)
  }
  return code
}

/**
 * Validates a redirect target and returns its normalized form. Only absolute
 * `http:` / `https:` URLs with a host and no embedded credentials pass;
 * `javascript:`, `data:`, `file:`, `vbscript:` and every other scheme are
 * rejected, as are whitespace and control / invisible characters anywhere in
 * the string. Store and redirect to the RETURNED value, not the input, so the
 * stored URL is exactly the one that was checked.
 *
 * @param value - The candidate target URL.
 * @returns The normalized URL (`URL#href`).
 * @throws {ShortLinkError} `invalid_target_url` when the URL is not allowed.
 */
export const validateTargetUrl = (value: unknown): string => {
  const reject = (reason: string, cause?: unknown): never => {
    throw new ShortLinkError('invalid_target_url', `Invalid target URL: ${reason}`, { cause })
  }

  if (typeof value !== 'string' || value.length === 0) {
    return reject('it must be a non-empty string.')
  }
  if (value.length > MAX_TARGET_URL_LENGTH) {
    return reject(`it must be at most ${MAX_TARGET_URL_LENGTH} characters.`)
  }
  if (FORBIDDEN_URL_CHARACTERS.test(value)) {
    return reject('it must not contain whitespace or control characters (percent-encode them).')
  }

  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    return reject('it must be an absolute URL such as https://example.com/page.', error)
  }

  if (!ALLOWED_TARGET_PROTOCOLS.includes(url.protocol)) {
    return reject('only http and https links are allowed.')
  }
  if (url.hostname.length === 0) {
    return reject('it must include a host name.')
  }
  if (url.username !== '' || url.password !== '') {
    return reject('it must not contain a user name or password.')
  }
  if (url.href.length > MAX_TARGET_URL_LENGTH) {
    return reject(`it must be at most ${MAX_TARGET_URL_LENGTH} characters.`)
  }
  return url.href
}
