import type { EncryptionConfig, EncryptionProvider } from '@molecule/api-encryption'

const text = new TextEncoder()
// `ignoreBOM` keeps a leading U+FEFF in the plaintext; the default decoder drops it.
const decode = new TextDecoder('utf-8', { ignoreBOM: true })
const keyPattern = /^[a-f0-9]{64}$/i
const ciphertextPattern = /^v(\d{1,5}):([a-f0-9]{24}):([a-f0-9]{32}):((?:[a-f0-9]{2})*)$/

/** Web Crypto AES configuration, including previously deployed key versions. */
export interface WebCryptoAesConfig extends EncryptionConfig {
  /** Keys to retain for decrypting ciphertext after key rotation. */
  priorKeys?: ReadonlyArray<{ version: number; key: string }>
}

/** Converts ciphertext bytes into the Node bond’s hexadecimal wire format. */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Decodes a validated sequence of hexadecimal bytes. */
function bytes(value: string): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(value.length / 2)
  for (let i = 0; i < output.length; i++)
    output[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16)
  return output
}

/** Validates and decodes a 256-bit key. */
function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  if (!keyPattern.test(key)) throw new Error('AES-256-GCM requires a 64-digit hexadecimal key.')
  return bytes(key)
}

/** Rejects key versions outside the shared AES keyring format. */
function validateVersion(version: number): void {
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) {
    throw new Error('AES key version must be an integer from 0 to 65535.')
  }
}

/** Compares bytes without stopping at the first differing byte. */
function sameKey(first: Uint8Array, second: Uint8Array): boolean {
  if (first.byteLength !== second.byteLength) return false
  let difference = 0
  for (let i = 0; i < first.length; i++) difference |= first[i] ^ second[i]
  return difference === 0
}

/** Imports the key for both encryption and decryption. */
function importKey(key: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/**
 * Creates an AES-256-GCM provider compatible with the Node bond's field ciphertext.
 * @param config - The active key and any historical versions needed for reads.
 * @returns An encryption provider supporting authenticated field encryption and key rotation.
 */
export function createProvider(config: WebCryptoAesConfig): EncryptionProvider {
  if (config.algorithm !== undefined && config.algorithm !== 'aes-256-gcm') {
    throw new Error('The Web Crypto encryption bond supports AES-256-GCM.')
  }
  let version = config.keyVersion ?? 1
  validateVersion(version)
  let current = keyBytes(config.key)
  const keyring = new Map([[version, current]])
  for (const prior of config.priorKeys ?? []) {
    validateVersion(prior.version)
    if (keyring.has(prior.version)) throw new Error('Duplicate AES key version.')
    keyring.set(prior.version, keyBytes(prior.key))
  }

  return {
    async encrypt(plaintext, context) {
      const key = current
      const keyVersion = version
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: context ? text.encode(context) : undefined },
          await importKey(key),
          text.encode(plaintext),
        ),
      )
      return `v${keyVersion}:${hex(iv)}:${hex(sealed.subarray(-16))}:${hex(sealed.subarray(0, -16))}`
    },
    async decrypt(ciphertext, context) {
      const match = ciphertextPattern.exec(ciphertext)
      if (!match) throw new Error('Invalid AES ciphertext format.')
      const [, version, iv, tag, body] = match
      const key = keyring.get(Number(version))
      if (!key) throw new Error('The ciphertext key version is unavailable.')
      return decode.decode(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: bytes(iv),
            additionalData: context ? text.encode(context) : undefined,
          },
          await importKey(key),
          bytes(body + tag),
        ),
      )
    },
    async hash(data) {
      return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(data))))
    },
    async verify(data, expected) {
      if (!/^[a-f0-9]{64}$/.test(expected)) return false
      return sameKey(
        new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(data))),
        bytes(expected),
      )
    },
    async rotateKey(oldKey, newKey) {
      if (!sameKey(current, keyBytes(oldKey)))
        throw new Error('Old key does not match the current key.')
      const next = Math.max(...keyring.keys()) + 1
      validateVersion(next)
      const nextKey = keyBytes(newKey)
      keyring.set(next, nextKey)
      version = next
      current = nextKey
    },
  }
}
