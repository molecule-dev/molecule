/**
 * Single-use two-factor authentication recovery codes: high-entropy generation,
 * keyed HMAC-SHA256 (`hmac-v1:<saltHex>:<hmacHex>`) with legacy salted SHA-256
 * fallback, constant-time verification, and missing-column migration fallback.
 *
 * @module
 */

import crypto from 'node:crypto'

import { getLogger } from '@molecule/api-bond'

import {
  DEFAULT_RECOVERY_CODE_LENGTH,
  getUserResourceHooks,
  MIN_RECOVERY_CODE_LENGTH,
} from '../hooks.js'

const logger = getLogger()

export { DEFAULT_RECOVERY_CODE_LENGTH, MIN_RECOVERY_CODE_LENGTH }

/**
 * Storage prefix identifying keyed HMAC-SHA256 recovery code hashes (`hmac-v1:<saltHex>:<hmacHex>`).
 */
export const RECOVERY_CODE_HMAC_PREFIX = 'hmac-v1:'

/**
 * Visually unambiguous uppercase alphanumeric alphabet (excludes `0`, `O`, `1`, `I`, `L`).
 * 31 symbols → `31 * 8 = 248 <= 256` for unbiased rejection sampling from `crypto.randomBytes`.
 */
const RECOVERY_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const MAX_UNBIASED_BYTE =
  Math.floor(256 / RECOVERY_CODE_ALPHABET.length) * RECOVERY_CODE_ALPHABET.length
const RECOVERY_CODE_GROUP_LEN = 4

let warnedUnkeyedRecoveryHash = false

/**
 * Options for {@link generateRecoveryCodes}.
 */
export interface GenerateRecoveryCodesOptions {
  /**
   * Number of unambiguous characters per code, formatted in 4-character groups
   * (defaults to `hooks.recoveryCodeLength ?? 20`; minimum `8`).
   */
  length?: number
  /**
   * Optional explicit HMAC-SHA256 secret key. Overrides `hooks.recoveryCodeSecret`,
   * `process.env.TWO_FACTOR_RECOVERY_SECRET`, and `process.env.JWT_SECRET`.
   */
  secret?: string
}

/**
 * Returns `value` when it is a non-empty string, otherwise `undefined`.
 *
 * @param value - Candidate secret value.
 * @returns Non-empty string or `undefined`.
 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Resolves the HMAC-SHA256 secret used to key recovery code hashes in priority order:
 * `explicitSecret ?? hooks.recoveryCodeSecret ?? process.env.TWO_FACTOR_RECOVERY_SECRET ?? process.env.JWT_SECRET`.
 * Empty strings are ignored so fallback continues cleanly.
 *
 * @param explicitSecret - Optional per-call secret override.
 * @returns The resolved secret string, or `undefined` when none is configured.
 */
export function resolveRecoveryCodeSecret(explicitSecret?: string): string | undefined {
  return (
    nonEmptyString(explicitSecret) ??
    nonEmptyString(getUserResourceHooks().recoveryCodeSecret) ??
    nonEmptyString(process.env.TWO_FACTOR_RECOVERY_SECRET) ??
    nonEmptyString(process.env.JWT_SECRET)
  )
}

/**
 * Resolves the effective recovery code character length (default `20`, minimum `8`).
 *
 * @param length - Optional per-call length override.
 * @returns Effective character count (`>= 8`).
 */
function resolveRecoveryCodeLength(length?: number): number {
  const candidate =
    length ?? getUserResourceHooks().recoveryCodeLength ?? DEFAULT_RECOVERY_CODE_LENGTH
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return DEFAULT_RECOVERY_CODE_LENGTH
  }
  return Math.max(MIN_RECOVERY_CODE_LENGTH, Math.floor(candidate))
}

/**
 * Formats a raw alphanumeric recovery code into hyphen-delimited 4-character groups
 * (e.g. 20 characters → `XXXX-XXXX-XXXX-XXXX-XXXX`).
 *
 * @param raw - Unformatted recovery code characters.
 * @returns Hyphen-grouped recovery code.
 */
function formatRecoveryCode(raw: string): string {
  const groups: string[] = []
  for (let i = 0; i < raw.length; i += RECOVERY_CODE_GROUP_LEN) {
    groups.push(raw.slice(i, i + RECOVERY_CODE_GROUP_LEN))
  }
  return groups.join('-')
}

/**
 * Normalizes a recovery code candidate by stripping whitespace and hyphens and uppercasing.
 *
 * @param code - Raw user-supplied recovery code.
 * @returns Normalized uppercase alphanumeric string.
 */
export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase()
}

/**
 * Generates one random unambiguous recovery code formatted in 4-character groups using
 * `crypto.randomBytes` with unbiased rejection sampling.
 *
 * @param length - Number of characters to generate (defaults to {@link DEFAULT_RECOVERY_CODE_LENGTH}).
 * @returns Formatted recovery code (e.g. `XXXX-XXXX-XXXX-XXXX-XXXX` at default length 20).
 */
function generateSingleRecoveryCode(length: number): string {
  const chars: string[] = []
  const batchSize = Math.max(16, length * 2)
  while (chars.length < length) {
    const bytes = crypto.randomBytes(batchSize)
    for (let i = 0; i < bytes.length && chars.length < length; i += 1) {
      const byte = bytes[i]!
      if (byte < MAX_UNBIASED_BYTE) {
        chars.push(RECOVERY_CODE_ALPHABET[byte % RECOVERY_CODE_ALPHABET.length]!)
      }
    }
  }
  return formatRecoveryCode(chars.join(''))
}

/**
 * Computes a recovery code hash suitable for storage in `usersSecrets.twoFactorRecoveryCodes`.
 *
 * When an HMAC secret is available (via `secret`, `hooks.recoveryCodeSecret`,
 * `process.env.TWO_FACTOR_RECOVERY_SECRET`, or `process.env.JWT_SECRET`), computes a keyed
 * HMAC-SHA256 hash formatted as `hmac-v1:<saltHex>:<hmacHex>`. When no secret is configured,
 * falls back cleanly to salted SHA-256 (`<saltHex>:<sha256Hex>`).
 *
 * @param code - Plaintext recovery code (formatted or normalized).
 * @param secret - Optional explicit HMAC-SHA256 secret key.
 * @returns Hash string suitable for storage in `usersSecrets.twoFactorRecoveryCodes`.
 */
export function hashRecoveryCode(code: string, secret?: string): string {
  const saltHex = crypto.randomBytes(16).toString('hex')
  const normalized = normalizeRecoveryCode(code)
  const hmacKey = resolveRecoveryCodeSecret(secret)
  if (hmacKey) {
    const hmacHex = crypto
      .createHmac('sha256', hmacKey)
      .update(`${saltHex}:${normalized}`)
      .digest('hex')
    return `${RECOVERY_CODE_HMAC_PREFIX}${saltHex}:${hmacHex}`
  }

  if (!warnedUnkeyedRecoveryHash) {
    warnedUnkeyedRecoveryHash = true
    logger.warn?.(
      'No 2FA recovery code HMAC secret configured; falling back to salted SHA-256. Set TWO_FACTOR_RECOVERY_SECRET or JWT_SECRET (or configureUserResource({ recoveryCodeSecret })) to enable keyed HMAC-SHA256.',
    )
  }
  const digestHex = crypto.createHash('sha256').update(`${saltHex}:${normalized}`).digest('hex')
  return `${saltHex}:${digestHex}`
}

/**
 * Generates `count` unique single-use recovery codes (default 20 unambiguous characters
 * formatted as `XXXX-XXXX-XXXX-XXXX-XXXX`, ~99 bits of entropy) and their hashes. Plaintext
 * codes are returned once for display to the user; only the hashes are stored in
 * `usersSecrets.twoFactorRecoveryCodes`.
 *
 * @param count - Number of recovery codes to generate (defaults to `10`).
 * @param options - Optional code length and HMAC secret overrides.
 * @returns Plaintext `codes` and parallel `hashes`.
 */
export function generateRecoveryCodes(
  count = 10,
  options?: GenerateRecoveryCodesOptions,
): { codes: string[]; hashes: string[] } {
  const target = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 10
  const length = resolveRecoveryCodeLength(options?.length)
  const seen = new Set<string>()
  const codes: string[] = []
  const hashes: string[] = []

  while (codes.length < target) {
    const code = generateSingleRecoveryCode(length)
    if (seen.has(code)) continue
    seen.add(code)
    codes.push(code)
    hashes.push(hashRecoveryCode(code, options?.secret))
  }

  return { codes, hashes }
}

/**
 * Safely parses a stored `twoFactorRecoveryCodes` column (JSON string or string array).
 *
 * @param raw - Raw column value read from `usersSecrets`.
 * @returns Array of stored recovery code hash strings (`hmac-v1:...` or legacy `saltHex:sha256Hex`).
 */
export function parseStoredRecoveryCodes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.length > 0)
  }
  if (typeof raw !== 'string') {
    return []
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch (_error) {
    // Malformed JSON in legacy/corrupted column — treat as no stored recovery codes.
    return []
  }
}

/**
 * Checks a candidate recovery code in constant time against every stored hash and removes
 * ONLY the matched hash (enforcing single-use semantics). Evaluates every hash without
 * short-circuiting so response timing does not leak which slot matched.
 *
 * Verifies both keyed `hmac-v1:<saltHex>:<hmacHex>` hashes (using the resolved HMAC secret)
 * and legacy salted SHA-256 `<saltHex>:<sha256Hex>` hashes for full backward compatibility
 * with previously issued recovery codes.
 *
 * @param candidate - User-supplied recovery code (case-, hyphen-, and whitespace-insensitive).
 * @param hashes - Stored array of recovery code hashes.
 * @param secret - Optional explicit HMAC-SHA256 secret key.
 * @returns Whether a code matched and the remaining unused hashes.
 */
export function matchAndRemoveRecoveryCode(
  candidate: string,
  hashes: string[],
  secret?: string,
): { matched: boolean; remaining: string[] } {
  const normalized = normalizeRecoveryCode(candidate)
  if (!normalized || hashes.length === 0) {
    return { matched: false, remaining: [...hashes] }
  }

  const hmacKey = resolveRecoveryCodeSecret(secret)
  let matchedIndex = -1

  for (let i = 0; i < hashes.length; i += 1) {
    const entry = hashes[i]
    if (typeof entry !== 'string') continue

    let expectedHex: string
    let computedHex: string

    if (entry.startsWith(RECOVERY_CODE_HMAC_PREFIX)) {
      if (!hmacKey) continue
      const rest = entry.slice(RECOVERY_CODE_HMAC_PREFIX.length)
      const sep = rest.indexOf(':')
      if (sep <= 0 || sep === rest.length - 1 || rest.indexOf(':', sep + 1) !== -1) continue
      const saltHex = rest.slice(0, sep)
      expectedHex = rest.slice(sep + 1)
      computedHex = crypto
        .createHmac('sha256', hmacKey)
        .update(`${saltHex}:${normalized}`)
        .digest('hex')
    } else {
      const sep = entry.indexOf(':')
      if (sep <= 0 || sep === entry.length - 1 || entry.indexOf(':', sep + 1) !== -1) continue
      const saltHex = entry.slice(0, sep)
      expectedHex = entry.slice(sep + 1)
      computedHex = crypto.createHash('sha256').update(`${saltHex}:${normalized}`).digest('hex')
    }

    const a = Buffer.from(computedHex, 'utf-8')
    const b = Buffer.from(expectedHex, 'utf-8')
    if (a.length === b.length && crypto.timingSafeEqual(a, b) && matchedIndex === -1) {
      matchedIndex = i
    }
  }

  if (matchedIndex === -1) {
    return { matched: false, remaining: [...hashes] }
  }

  return {
    matched: true,
    remaining: hashes.filter((_, idx) => idx !== matchedIndex),
  }
}

/**
 * Checks whether a database error indicates that `usersSecrets.twoFactorRecoveryCodes`
 * has not yet been added by a migration (Postgres `42703`, SQLite `no such column`,
 * MySQL `ER_BAD_FIELD_ERROR` / `Unknown column`).
 *
 * @param error - Database error to inspect.
 * @returns `true` if the error is a missing `twoFactorRecoveryCodes` column error.
 */
export function isMissingRecoveryCodesColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown; cause?: unknown }
  const code = err.code !== undefined ? String(err.code) : ''
  const message = typeof err.message === 'string' ? err.message : ''

  if (
    code === '42703' ||
    /no such column.*twoFactorRecoveryCodes/i.test(message) ||
    /has no column named.*twoFactorRecoveryCodes/i.test(message) ||
    /unknown column.*twoFactorRecoveryCodes/i.test(message) ||
    /column "twoFactorRecoveryCodes".*does not exist/i.test(message) ||
    (code === 'ER_BAD_FIELD_ERROR' && /twoFactorRecoveryCodes/i.test(message))
  ) {
    return true
  }

  if (err.cause && err.cause !== error) {
    return isMissingRecoveryCodesColumnError(err.cause)
  }

  return false
}

/**
 * Executes a `usersSecrets` write that includes `twoFactorRecoveryCodes`, retrying once
 * without that column (with a logged warning) if an un-migrated database rejects the
 * unknown column.
 *
 * @param patch - Secrets patch object to persist.
 * @param writeFn - Function executing the underlying database write.
 * @returns The write result plus `droppedRecoveryCodes` indicating whether the fallback ran.
 */
export async function writeSecretsWithRecoveryFallback<T>(
  patch: Record<string, unknown>,
  writeFn: (data: Record<string, unknown>) => Promise<T>,
): Promise<{ result: T; droppedRecoveryCodes: boolean }> {
  if (!Object.hasOwn(patch, 'twoFactorRecoveryCodes')) {
    return { result: await writeFn(patch), droppedRecoveryCodes: false }
  }

  try {
    return { result: await writeFn(patch), droppedRecoveryCodes: false }
  } catch (error) {
    if (!isMissingRecoveryCodesColumnError(error)) {
      throw error
    }
    logger.warn(
      'usersSecrets.twoFactorRecoveryCodes column is missing; retrying write without recovery codes. Apply the latest usersSecrets schema migration to persist 2FA recovery codes.',
      { error },
    )
    const { twoFactorRecoveryCodes: _omitted, ...fallbackPatch } = patch
    return { result: await writeFn(fallbackPatch), droppedRecoveryCodes: true }
  }
}
