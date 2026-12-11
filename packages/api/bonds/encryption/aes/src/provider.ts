/**
 * AES-256-GCM implementation of `EncryptionProvider`.
 *
 * Uses Node.js built-in `crypto` module for all operations:
 * - **encrypt/decrypt**: AES-256-GCM with random IV and authentication tag
 * - **hash**: SHA-256
 * - **verify**: Timing-safe comparison of SHA-256 hashes
 * - **rotateKey**: Adds the new key to a versioned keyring (retaining prior
 *   keys) so ciphertext encrypted before the rotation still decrypts
 *
 * Ciphertext format: `v{keyVersion}:{iv}:{authTag}:{ciphertext}` (all
 * hex-encoded). `decrypt()` reads the `v{n}` tag and selects the matching key
 * from the keyring — so a rotation never orphans existing data.
 *
 * @module
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { EncryptStreamOptions } from '@molecule/api-encryption'

import { createDecryptStream, createEncryptStream, missingKeyMessage } from './stream.js'
import type { AesConfig, AesEncryptionProvider, AesEncryptStreamOptions } from './types.js'

/** AES-256-GCM algorithm identifier. */
const ALGORITHM = 'aes-256-gcm'

/** IV length in bytes (96-bit / 12 bytes recommended for GCM). */
const IV_LENGTH = 12

/** Authentication tag length in bytes. */
const AUTH_TAG_LENGTH = 16

/** Parses the `v{n}` key-version prefix of a ciphertext tag. */
const parseKeyVersion = (tag: string): number | null => {
  const match = /^v(\d+)$/.exec(tag)
  return match ? Number(match[1]) : null
}

/** A 256-bit key is exactly 64 hex characters. */
const HEX_256_BIT = /^[0-9a-fA-F]{64}$/

/**
 * Decode a hex-encoded 256-bit key, refusing anything that isn't exactly 64 hex
 * chars. `Buffer.from(x, 'hex')` SILENTLY truncates at the first non-hex byte
 * and silently drops an odd trailing nibble, so a typo'd or short key would
 * otherwise yield a wrong-length buffer that either 500s on every encrypt or —
 * worse — encrypts under a key nobody can reproduce. Fail loud at construction.
 *
 * @param key - The hex-encoded key to validate and decode.
 * @param label - Human context for the error (e.g. `'ENCRYPTION_KEY'`).
 * @returns The 32-byte key buffer.
 * @throws {Error} When the key is not exactly 64 hex characters.
 */
const decodeKey = (key: string, label: string): Buffer => {
  if (!HEX_256_BIT.test(key)) {
    throw new Error(
      `Invalid AES ${label}: expected exactly 64 hex characters (a 256-bit key); ` +
        `got ${key.length} character(s). Generate one with \`openssl rand -hex 32\`.`,
    )
  }
  return Buffer.from(key, 'hex')
}

/**
 * Creates an AES-256-GCM encryption provider.
 *
 * Rotation is transition-safe: keys are held in a version-keyed keyring.
 * `encrypt()` tags each ciphertext with the current key version, `decrypt()`
 * selects the key named by that tag, and `rotateKey()` ADDS the new key while
 * keeping prior keys — so ciphertext from before a rotation still decrypts.
 * Retire old keys explicitly (once their data is re-encrypted) via
 * `pruneKeyVersions()`.
 *
 * @param config - Provider configuration including the hex-encoded 256-bit key.
 * @returns An `AesEncryptionProvider` using AES-256-GCM.
 */
export const createProvider = (config: AesConfig): AesEncryptionProvider => {
  let currentVersion = config.keyVersion ?? 1
  let currentKey = decodeKey(config.key, 'key')
  // A version must fit the stream header (0–65535): checked here, not on the
  // first encryptStream() call (R93).
  if (!Number.isInteger(currentVersion) || currentVersion < 0 || currentVersion > 0xffff) {
    throw new Error(
      `keyVersion must be an integer from 0 to 65535 (got ${String(currentVersion)}).`,
    )
  }

  // Version -> key buffer. Rotation adds a new version and retains prior keys,
  // so ciphertext tagged with an older `v{n}` still decrypts. A prior key at
  // the CURRENT version would be silently overridden by it: refused.
  const keyring = new Map<number, Buffer>()
  for (const prior of config.priorKeys ?? []) {
    const priorKey = decodeKey(prior.key, `priorKeys[v${prior.version}]`)
    if (!Number.isInteger(prior.version) || prior.version < 0 || prior.version > 0xffff) {
      throw new Error(
        `priorKeys versions must be integers from 0 to 65535 (got ${String(prior.version)}).`,
      )
    }
    if (prior.version === currentVersion) {
      throw new Error(
        `priorKeys[v${prior.version}] names the current keyVersion; prior versions must differ.`,
      )
    }
    keyring.set(prior.version, priorKey)
  }
  keyring.set(currentVersion, currentKey)

  return {
    async encrypt(plaintext: string, context?: string): Promise<string> {
      const iv = randomBytes(IV_LENGTH)
      const cipher = createCipheriv(ALGORITHM, currentKey, iv, { authTagLength: AUTH_TAG_LENGTH })

      if (context) {
        cipher.setAAD(Buffer.from(context, 'utf-8'))
      }

      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
      const authTag = cipher.getAuthTag()

      return `v${currentVersion}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`
    },

    async decrypt(ciphertext: string, context?: string): Promise<string> {
      const parts = ciphertext.split(':')
      if (parts.length !== 4) {
        throw new Error('Invalid ciphertext format')
      }

      const version = parseKeyVersion(parts[0])
      if (version === null) {
        throw new Error('Invalid ciphertext format: missing or malformed key version prefix')
      }

      // Select the key that ENCRYPTED this ciphertext by its version tag — not
      // the current key — so pre-rotation ciphertext decrypts with its own key.
      const key = keyring.get(version)
      if (!key) {
        throw new Error(missingKeyMessage(version))
      }

      const iv = Buffer.from(parts[1], 'hex')
      const authTag = Buffer.from(parts[2], 'hex')
      const encrypted = Buffer.from(parts[3], 'hex')

      const decipher = createDecipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
      })
      decipher.setAuthTag(authTag)

      if (context) {
        decipher.setAAD(Buffer.from(context, 'utf-8'))
      }

      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
      return decrypted.toString('utf-8')
    },

    async hash(data: string): Promise<string> {
      return createHash('sha256').update(data, 'utf-8').digest('hex')
    },

    async verify(data: string, hashed: string): Promise<boolean> {
      const computed = Buffer.from(
        createHash('sha256').update(data, 'utf-8').digest('hex'),
        'utf-8',
      )
      const given = Buffer.from(hashed, 'utf-8')
      // Compared as BYTES: a candidate of the same character length but with
      // multi-byte characters made timingSafeEqual throw a RangeError (R93).
      if (computed.length !== given.length) {
        return false
      }

      return timingSafeEqual(computed, given)
    },

    async rotateKey(oldKey: string, newKey: string): Promise<void> {
      // Validate the NEW key before anything else: a malformed newKey must not
      // become currentKey (it would encrypt future data under a wrong-length /
      // truncated key). oldKey is only compared, so a bad one just fails to match;
      // check format up front because Buffer.from(..., 'hex') silently stops at
      // the first non-hex character and ignores trailing garbage.
      const newBuffer = decodeKey(newKey, 'newKey')
      if (typeof oldKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(oldKey)) {
        throw new Error('Old key does not match the current encryption key')
      }
      const oldBuffer = Buffer.from(oldKey, 'hex')

      if (oldBuffer.length !== currentKey.length || !timingSafeEqual(oldBuffer, currentKey)) {
        throw new Error('Old key does not match the current encryption key')
      }

      // Add the new key at the next FREE version and make it current: a prior
      // key may already hold currentVersion + 1 (a keyring seeded after a
      // rollback), and writing over it would orphan everything sealed under it
      // (R94). The prior key stays in the keyring so ciphertext tagged with the
      // old version still decrypts — rotation NEVER orphans existing data.
      // Retire old keys explicitly with pruneKeyVersions() once their data is
      // re-encrypted. The stream header carries versions up to 65535.
      const next = Math.max(currentVersion, ...keyring.keys()) + 1
      if (next > 0xffff) {
        throw new Error('rotateKey: no key version left below 65536; prune old versions first.')
      }
      currentVersion = next
      currentKey = newBuffer
      keyring.set(currentVersion, currentKey)
    },

    encryptStream(options?: AesEncryptStreamOptions) {
      return createEncryptStream({
        key: currentKey,
        version: currentVersion,
        context: options?.context,
        chunkBytes: options?.chunkBytes ?? config.streamChunkBytes,
      })
    },

    decryptStream(options?: EncryptStreamOptions) {
      return createDecryptStream({
        context: options?.context,
        resolveKey: (version) => keyring.get(version),
      })
    },

    pruneKeyVersions(keep?: number[]): number[] {
      const retained = new Set<number>([currentVersion, ...(keep ?? [])])
      const pruned: number[] = []

      for (const version of keyring.keys()) {
        if (!retained.has(version)) {
          pruned.push(version)
        }
      }
      for (const version of pruned) {
        keyring.delete(version)
      }

      return pruned
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: AesEncryptionProvider | null = null

/**
 * Default AES-256-GCM encryption provider instance.
 *
 * Lazily initializes on first property access using the `ENCRYPTION_KEY`
 * environment variable (hex-encoded 256-bit key). This singleton starts a
 * fresh keyring at version 1 on each process, so a rotation performed in a
 * prior process is NOT restored here — for rotation that survives restarts,
 * construct with `createProvider({ key, priorKeys })` seeding the historical
 * keys from your secret store.
 *
 * @throws {Error} If `ENCRYPTION_KEY` environment variable is not set.
 */
export const provider: AesEncryptionProvider = new Proxy({} as AesEncryptionProvider, {
  get(_, prop, receiver) {
    if (!_provider) {
      const key = process.env['ENCRYPTION_KEY']
      if (!key) {
        throw new Error(
          'ENCRYPTION_KEY environment variable is required for AES encryption provider',
        )
      }
      _provider = createProvider({ key })
    }
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) {
      const key = process.env['ENCRYPTION_KEY']
      if (!key) {
        throw new Error(
          'ENCRYPTION_KEY environment variable is required for AES encryption provider',
        )
      }
      _provider = createProvider({ key })
    }
    return Reflect.set(_provider, prop, value)
  },
})
