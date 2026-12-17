/**
 * Single-use two-factor authentication recovery codes: generation, salted SHA-256
 * hashing, constant-time verification, and missing-column migration fallback.
 *
 * @module
 */

import crypto from 'node:crypto'

import { getLogger } from '@molecule/api-bond'

const logger = getLogger()

/**
 * Visually unambiguous uppercase alphanumeric alphabet (excludes `0`, `O`, `1`, `I`, `L`).
 * 31 symbols → `31 * 8 = 248 <= 256` for unbiased rejection sampling from `crypto.randomBytes`.
 */
const RECOVERY_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const MAX_UNBIASED_BYTE =
  Math.floor(256 / RECOVERY_CODE_ALPHABET.length) * RECOVERY_CODE_ALPHABET.length
const RECOVERY_CODE_HALF_LEN = 4
const RECOVERY_CODE_TOTAL_CHARS = RECOVERY_CODE_HALF_LEN * 2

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
 * Generates one random unambiguous `XXXX-XXXX` recovery code using `crypto.randomBytes`
 * with unbiased rejection sampling.
 *
 * @returns Formatted `XXXX-XXXX` recovery code.
 */
function generateSingleRecoveryCode(): string {
  const chars: string[] = []
  while (chars.length < RECOVERY_CODE_TOTAL_CHARS) {
    const bytes = crypto.randomBytes(16)
    for (let i = 0; i < bytes.length && chars.length < RECOVERY_CODE_TOTAL_CHARS; i += 1) {
      const byte = bytes[i]!
      if (byte < MAX_UNBIASED_BYTE) {
        chars.push(RECOVERY_CODE_ALPHABET[byte % RECOVERY_CODE_ALPHABET.length]!)
      }
    }
  }
  const raw = chars.join('')
  return `${raw.slice(0, RECOVERY_CODE_HALF_LEN)}-${raw.slice(RECOVERY_CODE_HALF_LEN)}`
}

/**
 * Computes a salted SHA-256 hash (`saltHex:sha256Hex`) of a recovery code.
 *
 * @param code - Plaintext recovery code (formatted or normalized).
 * @returns Salted hash string suitable for storage in `usersSecrets.twoFactorRecoveryCodes`.
 */
export function hashRecoveryCode(code: string): string {
  const saltHex = crypto.randomBytes(16).toString('hex')
  const normalized = normalizeRecoveryCode(code)
  const digestHex = crypto.createHash('sha256').update(`${saltHex}:${normalized}`).digest('hex')
  return `${saltHex}:${digestHex}`
}

/**
 * Generates `count` unique single-use recovery codes (`XXXX-XXXX`) and their salted
 * SHA-256 hashes. Plaintext codes are returned once for display to the user; only the
 * hashes are stored in `usersSecrets.twoFactorRecoveryCodes`.
 *
 * @param count - Number of recovery codes to generate (defaults to `10`).
 * @returns Plaintext `codes` and parallel salted `hashes`.
 */
export function generateRecoveryCodes(count = 10): { codes: string[]; hashes: string[] } {
  const target = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 10
  const seen = new Set<string>()
  const codes: string[] = []
  const hashes: string[] = []

  while (codes.length < target) {
    const code = generateSingleRecoveryCode()
    if (seen.has(code)) continue
    seen.add(code)
    codes.push(code)
    hashes.push(hashRecoveryCode(code))
  }

  return { codes, hashes }
}

/**
 * Safely parses a stored `twoFactorRecoveryCodes` column (JSON string or string array).
 *
 * @param raw - Raw column value read from `usersSecrets`.
 * @returns Array of stored `saltHex:sha256Hex` hash strings.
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
 * @param candidate - User-supplied recovery code (case-, hyphen-, and whitespace-insensitive).
 * @param hashes - Stored array of `saltHex:sha256Hex` recovery code hashes.
 * @returns Whether a code matched and the remaining unused hashes.
 */
export function matchAndRemoveRecoveryCode(
  candidate: string,
  hashes: string[],
): { matched: boolean; remaining: string[] } {
  const normalized = normalizeRecoveryCode(candidate)
  if (!normalized || hashes.length === 0) {
    return { matched: false, remaining: [...hashes] }
  }

  let matchedIndex = -1

  for (let i = 0; i < hashes.length; i += 1) {
    const entry = hashes[i]
    if (typeof entry !== 'string') continue
    const sep = entry.indexOf(':')
    if (sep <= 0 || sep === entry.length - 1) continue

    const saltHex = entry.slice(0, sep)
    const expectedHex = entry.slice(sep + 1)
    const computedHex = crypto.createHash('sha256').update(`${saltHex}:${normalized}`).digest('hex')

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
