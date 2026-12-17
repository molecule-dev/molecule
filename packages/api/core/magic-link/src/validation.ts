/**
 * Shared input rules every magic-link bond applies: email normalization,
 * same-origin redirect paths, the lifetime default and cap, and hiding the
 * token on an issued link.
 *
 * @module
 */

import { MagicLinkError } from './errors.js'
import type { MagicLinkIssued } from './types.js'

/** Default link lifetime: 15 minutes. */
export const DEFAULT_MAGIC_LINK_TTL_SECONDS = 900

/** Longest link lifetime: 1 hour. Longer requested lifetimes are capped to it. */
export const MAX_MAGIC_LINK_TTL_SECONDS = 3600

/** Longest accepted email address (RFC 5321 path limit). */
export const MAX_MAGIC_LINK_EMAIL_LENGTH = 254

/** Longest accepted `redirectTo` path. */
export const MAX_MAGIC_LINK_REDIRECT_LENGTH = 2048

/** Longest accepted local part (before the `@`). */
const MAX_LOCAL_PART_LENGTH = 64

/** One RFC 5322 `atext` character, or any Unicode letter or digit (internationalized addresses). */
const ATEXT = "[\\p{L}\\p{N}!#$%&'*+/=?^_`{|}~-]"

/** A dot-atom local part: no quoted strings, no leading, trailing or doubled dots. */
const LOCAL_PART = new RegExp(`^${ATEXT}+(?:\\.${ATEXT}+)*$`, 'u')

/** One domain label: letters and digits, inner hyphens, at most 63 characters. */
const DOMAIN_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u

/** Whitespace, control and invisible format characters, and backslashes: never in a redirect path. */
const UNSAFE_REDIRECT_CHARACTERS = /[\s\p{Cc}\p{Cf}\\]/u

/** Placeholder origin a redirect path is resolved against to prove it stays same-origin. */
const REDIRECT_BASE = 'https://magic-link.invalid'

/**
 * Normalizes an email address the way every bond stores it: NFC, trimmed,
 * lowercased. Only a single plain `local@domain` address passes, so a value
 * such as `victim@a.com,attacker@b.com` or `Name <x@y.com>` can never reach
 * the mailer as two recipients.
 *
 * @param email - The address from the request.
 * @returns The normalized address.
 * @throws {MagicLinkError} `invalid_email` when it is not a single plain address.
 */
export const normalizeMagicLinkEmail = (email: unknown): string => {
  if (typeof email !== 'string') {
    throw new MagicLinkError('invalid_email', 'Enter a valid email address.')
  }
  const normalized = email.normalize('NFC').trim().toLowerCase()
  const parts = normalized.split('@')
  if (normalized.length > MAX_MAGIC_LINK_EMAIL_LENGTH || parts.length !== 2) {
    throw new MagicLinkError('invalid_email', 'Enter a valid email address.')
  }
  const [localPart, domain] = parts
  const labels = domain.split('.')
  if (
    localPart.length > MAX_LOCAL_PART_LENGTH ||
    !LOCAL_PART.test(localPart) ||
    labels.length < 2 ||
    !labels.every((label) => DOMAIN_LABEL.test(label))
  ) {
    throw new MagicLinkError('invalid_email', 'Enter a valid email address.')
  }
  return normalized
}

/**
 * Validates a post-sign-in redirect: a same-origin path that starts with
 * exactly one `/`. Refuses `//evil.com`, `/\evil.com`, absolute URLs,
 * whitespace and control characters (browsers drop tabs and newlines, which
 * turns `/\t/evil.com` into `//evil.com`), and paths whose dot segments
 * resolve to `//`.
 *
 * @param redirectTo - The candidate path.
 * @returns The path, unchanged.
 * @throws {MagicLinkError} `invalid_redirect` when it is not a safe same-origin path.
 */
export const validateMagicLinkRedirect = (redirectTo: unknown): string => {
  const refuse = (): MagicLinkError =>
    new MagicLinkError(
      'invalid_redirect',
      'redirectTo must be a path on this site that starts with a single "/".',
    )
  if (
    typeof redirectTo !== 'string' ||
    redirectTo.length > MAX_MAGIC_LINK_REDIRECT_LENGTH ||
    !redirectTo.startsWith('/') ||
    redirectTo.startsWith('//') ||
    UNSAFE_REDIRECT_CHARACTERS.test(redirectTo)
  ) {
    throw refuse()
  }
  const resolved = new URL(redirectTo, REDIRECT_BASE)
  if (resolved.origin !== REDIRECT_BASE || resolved.pathname.startsWith('//')) {
    throw refuse()
  }
  return redirectTo
}

/**
 * Checks a redirect path without throwing. Re-check any stored or
 * client-supplied path with it before `res.redirect()`.
 *
 * @param redirectTo - The candidate path.
 * @returns `true` when {@link validateMagicLinkRedirect} accepts it.
 */
export const isSafeMagicLinkRedirect = (redirectTo: unknown): boolean => {
  try {
    validateMagicLinkRedirect(redirectTo)
    return true
  } catch (_error) {
    // Any refusal means "not safe"; the reason does not matter here.
    return false
  }
}

/**
 * Resolves a requested lifetime: the default when none is given, otherwise a
 * positive whole number of seconds capped to {@link MAX_MAGIC_LINK_TTL_SECONDS}.
 *
 * @param ttlSeconds - The requested lifetime, or `undefined`.
 * @param defaultTtlSeconds - Lifetime used when none is requested (also capped).
 * @returns The lifetime in seconds, 1 to 3600.
 * @throws {MagicLinkError} `invalid_ttl` when it is not a positive whole number.
 */
export const resolveMagicLinkTtl = (
  ttlSeconds: unknown,
  defaultTtlSeconds: number = DEFAULT_MAGIC_LINK_TTL_SECONDS,
): number => {
  const requested = ttlSeconds === undefined || ttlSeconds === null ? defaultTtlSeconds : ttlSeconds
  if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1) {
    throw new MagicLinkError(
      'invalid_ttl',
      'ttlSeconds must be a positive whole number of seconds.',
    )
  }
  return Math.min(requested, MAX_MAGIC_LINK_TTL_SECONDS)
}

/**
 * Copies an issued link with `token` made non-enumerable and read-only, so
 * `res.json(issued)`, `JSON.stringify`, object spread and `console.log` never
 * expose it. `issued.token` and `const { token } = issued` still read it.
 *
 * @param issued - The issued link.
 * @returns A copy whose `token` is hidden from serialization.
 */
export const hideMagicLinkToken = (issued: MagicLinkIssued): MagicLinkIssued => {
  const copy: MagicLinkIssued = {
    id: issued.id,
    token: issued.token,
    email: issued.email,
    expiresAt: issued.expiresAt,
  }
  Object.defineProperty(copy, 'token', { enumerable: false, writable: false, configurable: false })
  return copy
}
