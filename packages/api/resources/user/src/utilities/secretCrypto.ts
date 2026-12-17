/**
 * Transparent at-rest encryption for TOTP secrets stored in `usersSecrets`.
 *
 * Uses the bonded `'encryption'` provider (`@molecule/api-bond`) when present,
 * with AAD context `'user-2fa:<userId>'` and an explicit `'enc:v1:'` prefix so
 * legacy plaintext rows continue to decrypt seamlessly while new writes are
 * encrypted whenever an encryption bond is wired.
 *
 * @module
 */

import { get } from '@molecule/api-bond'

/** Versioned prefix identifying an encrypted TOTP secret at rest. */
export const TWO_FACTOR_SECRET_ENC_PREFIX = 'enc:v1:'

interface EncryptionBond {
  encrypt(value: string, context?: string): Promise<string>
  decrypt(value: string, context?: string): Promise<string>
}

/**
 * Returns the bonded encryption provider when present and structurally valid.
 *
 * @returns The encryption provider, or `null` if none is bonded.
 */
function getEncryptionProvider(): EncryptionBond | null {
  const provider = get<Partial<EncryptionBond>>('encryption')
  if (
    provider &&
    typeof provider.encrypt === 'function' &&
    typeof provider.decrypt === 'function'
  ) {
    return provider as EncryptionBond
  }
  return null
}

/**
 * Builds the per-user AAD context binding a ciphertext to a specific account.
 *
 * @param userId - The owning user id.
 * @returns AAD context string.
 */
function twoFactorAadContext(userId: string): string {
  return `user-2fa:${userId}`
}

/**
 * Encrypts a plaintext TOTP secret for storage when an encryption provider is bonded.
 * Falls back to returning the plaintext unchanged when no encryption bond is configured.
 *
 * @param plain - Plaintext base32 TOTP secret.
 * @param userId - Owning user id used as AAD context.
 * @returns `'enc:v1:<ciphertext>'` when encrypted, or `plain` when no encryption bond is present.
 */
export async function encryptTwoFactorSecret(plain: string, userId: string): Promise<string> {
  const enc = getEncryptionProvider()
  if (!enc) {
    return plain
  }
  const ciphertext = await enc.encrypt(plain, twoFactorAadContext(userId))
  return `${TWO_FACTOR_SECRET_ENC_PREFIX}${ciphertext}`
}

/**
 * Decrypts a stored TOTP secret. Values prefixed with `'enc:v1:'` require a bonded
 * encryption provider and are authenticated against AAD `'user-2fa:<userId>'`. Unprefixed
 * legacy plaintext rows are returned unchanged without touching the encryption bond.
 *
 * @param stored - The stored value from `usersSecrets`.
 * @param userId - Owning user id used as AAD context.
 * @returns Plaintext base32 TOTP secret.
 * @throws {Error} When `stored` is encrypted (`enc:v1:`) and no encryption provider is bonded,
 *   or when decryption/authentication fails.
 */
export async function decryptTwoFactorSecret(stored: string, userId: string): Promise<string> {
  if (!stored.startsWith(TWO_FACTOR_SECRET_ENC_PREFIX)) {
    return stored
  }
  const enc = getEncryptionProvider()
  if (!enc) {
    throw new Error(
      'Encrypted two-factor secret requires a bonded encryption provider (bond("encryption", provider)).',
    )
  }
  const ciphertext = stored.slice(TWO_FACTOR_SECRET_ENC_PREFIX.length)
  return enc.decrypt(ciphertext, twoFactorAadContext(userId))
}
