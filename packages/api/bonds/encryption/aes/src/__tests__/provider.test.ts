import { randomBytes } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { createProvider } from '../provider.js'
import type { AesEncryptionProvider } from '../types.js'

/** Generates a random 256-bit hex key. */
const generateKey = (): string => randomBytes(32).toString('hex')

describe('AES-256-GCM encryption provider', () => {
  let provider: AesEncryptionProvider
  let testKey: string

  beforeEach(() => {
    testKey = generateKey()
    provider = createProvider({ key: testKey })
  })

  describe('key validation', () => {
    it('rejects a key that is not exactly 64 hex chars (no silent truncation)', () => {
      expect(() => createProvider({ key: '' })).toThrow(/64 hex/)
      expect(() => createProvider({ key: 'abcd' })).toThrow(/64 hex/)
      // 63 hex chars — Buffer.from would silently drop the odd nibble
      expect(() => createProvider({ key: 'a'.repeat(63) })).toThrow(/64 hex/)
      // 64 chars but contains a non-hex char — Buffer.from would truncate at it
      expect(() => createProvider({ key: 'g'.repeat(64) })).toThrow(/64 hex/)
    })

    it('rejects a malformed priorKeys entry', () => {
      expect(() =>
        createProvider({ key: generateKey(), priorKeys: [{ version: 1, key: 'short' }] }),
      ).toThrow(/64 hex/)
    })

    it('rejects a malformed newKey on rotate before it becomes current', async () => {
      const p = createProvider({ key: testKey })
      await expect(p.rotateKey(testKey, 'not-hex')).rejects.toThrow(/64 hex/)
    })
  })

  describe('encrypt / decrypt', () => {
    it('should encrypt and decrypt a plaintext string', async () => {
      const plaintext = 'hello world'
      const ciphertext = await provider.encrypt(plaintext)
      const decrypted = await provider.decrypt(ciphertext)

      expect(decrypted).toBe(plaintext)
    })

    it('should produce different ciphertexts for the same plaintext (random IV)', async () => {
      const plaintext = 'same input'
      const ct1 = await provider.encrypt(plaintext)
      const ct2 = await provider.encrypt(plaintext)

      expect(ct1).not.toBe(ct2)
    })

    it('should encrypt and decrypt with AAD context', async () => {
      const plaintext = 'sensitive data'
      const context = 'user:42'

      const ciphertext = await provider.encrypt(plaintext, context)
      const decrypted = await provider.decrypt(ciphertext, context)

      expect(decrypted).toBe(plaintext)
    })

    it('should fail to decrypt with wrong AAD context', async () => {
      const ciphertext = await provider.encrypt('data', 'correct-context')

      await expect(provider.decrypt(ciphertext, 'wrong-context')).rejects.toThrow()
    })

    it('should fail to decrypt with missing AAD context when one was used', async () => {
      const ciphertext = await provider.encrypt('data', 'some-context')

      await expect(provider.decrypt(ciphertext)).rejects.toThrow()
    })

    it('should handle empty strings', async () => {
      const ciphertext = await provider.encrypt('')
      const decrypted = await provider.decrypt(ciphertext)

      expect(decrypted).toBe('')
    })

    it('should handle unicode characters', async () => {
      const plaintext = 'Hello \u{1F600} world \u{00E9}\u{00E0}\u{00FC}\u{00F6}'
      const ciphertext = await provider.encrypt(plaintext)
      const decrypted = await provider.decrypt(ciphertext)

      expect(decrypted).toBe(plaintext)
    })

    it('should handle long strings', async () => {
      const plaintext = 'a'.repeat(10000)
      const ciphertext = await provider.encrypt(plaintext)
      const decrypted = await provider.decrypt(ciphertext)

      expect(decrypted).toBe(plaintext)
    })

    it('should include key version in ciphertext format', async () => {
      const ciphertext = await provider.encrypt('test')

      expect(ciphertext.startsWith('v1:')).toBe(true)
    })

    it('should use custom key version', async () => {
      const versionedProvider = createProvider({ key: testKey, keyVersion: 5 })
      const ciphertext = await versionedProvider.encrypt('test')

      expect(ciphertext.startsWith('v5:')).toBe(true)
    })

    it('should throw on invalid ciphertext format', async () => {
      await expect(provider.decrypt('not-valid-ciphertext')).rejects.toThrow(
        'Invalid ciphertext format',
      )
    })

    it('should throw on tampered ciphertext', async () => {
      const ciphertext = await provider.encrypt('data')
      const parts = ciphertext.split(':')
      // Tamper with the encrypted data
      parts[3] = 'ff'.repeat(parts[3].length / 2)
      const tampered = parts.join(':')

      await expect(provider.decrypt(tampered)).rejects.toThrow()
    })

    it('should fail to decrypt with a different key', async () => {
      const ciphertext = await provider.encrypt('secret')
      const otherProvider = createProvider({ key: generateKey() })

      await expect(otherProvider.decrypt(ciphertext)).rejects.toThrow()
    })
  })

  describe('hash', () => {
    it('should produce a deterministic hash', async () => {
      const hash1 = await provider.hash('test data')
      const hash2 = await provider.hash('test data')

      expect(hash1).toBe(hash2)
    })

    it('should produce different hashes for different inputs', async () => {
      const hash1 = await provider.hash('input-a')
      const hash2 = await provider.hash('input-b')

      expect(hash1).not.toBe(hash2)
    })

    it('should return a 64-character hex string (SHA-256)', async () => {
      const hashed = await provider.hash('data')

      expect(hashed).toMatch(/^[0-9a-f]{64}$/)
    })
  })

  describe('verify', () => {
    it('should return true for matching data and hash', async () => {
      const data = 'my-password'
      const hashed = await provider.hash(data)

      expect(await provider.verify(data, hashed)).toBe(true)
    })

    it('should return false for non-matching data', async () => {
      const hashed = await provider.hash('original')

      expect(await provider.verify('different', hashed)).toBe(false)
    })

    it('should return false for truncated hash', async () => {
      const hashed = await provider.hash('data')
      const truncated = hashed.slice(0, 32)

      expect(await provider.verify('data', truncated)).toBe(false)
    })
  })

  describe('rotateKey', () => {
    it('should rotate to a new key', async () => {
      const newKey = generateKey()

      await provider.rotateKey(testKey, newKey)

      // New encryptions should work
      const ciphertext = await provider.encrypt('after-rotation')
      const decrypted = await provider.decrypt(ciphertext)
      expect(decrypted).toBe('after-rotation')
    })

    it('should increment key version after rotation', async () => {
      const newKey = generateKey()
      await provider.rotateKey(testKey, newKey)

      const ciphertext = await provider.encrypt('test')
      expect(ciphertext.startsWith('v2:')).toBe(true)
    })

    it('should throw if old key does not match current key', async () => {
      const wrongOldKey = generateKey()
      const newKey = generateKey()

      await expect(provider.rotateKey(wrongOldKey, newKey)).rejects.toThrow(
        'Old key does not match the current encryption key',
      )
    })

    it('should reject an oldKey with trailing garbage or non-hex characters even if prefix matches', async () => {
      const newKey = generateKey()

      await expect(provider.rotateKey(`${testKey}zzzz`, newKey)).rejects.toThrow(
        'Old key does not match the current encryption key',
      )
      await expect(provider.rotateKey(`${testKey}!`, newKey)).rejects.toThrow(
        'Old key does not match the current encryption key',
      )
    })

    it('should still decrypt pre-rotation ciphertext after rotating (transition-safe)', async () => {
      const oldCiphertext = await provider.encrypt('before-rotation')
      expect(oldCiphertext.startsWith('v1:')).toBe(true)

      const newKey = generateKey()
      await provider.rotateKey(testKey, newKey)

      // The whole point: the keyring retains the old key, so ciphertext written
      // before the rotation still decrypts to the original plaintext.
      expect(await provider.decrypt(oldCiphertext)).toBe('before-rotation')
    })

    it('should still decrypt pre-rotation ciphertext that used an AAD context', async () => {
      const context = 'record:99'
      const oldCiphertext = await provider.encrypt('before-rotation', context)

      await provider.rotateKey(testKey, generateKey())

      expect(await provider.decrypt(oldCiphertext, context)).toBe('before-rotation')
    })

    it('should decrypt ciphertext across multiple rotations, each with its own key', async () => {
      const ctV1 = await provider.encrypt('era-1')

      const key2 = generateKey()
      await provider.rotateKey(testKey, key2)
      const ctV2 = await provider.encrypt('era-2')

      const key3 = generateKey()
      await provider.rotateKey(key2, key3)
      const ctV3 = await provider.encrypt('era-3')

      expect(ctV1.startsWith('v1:')).toBe(true)
      expect(ctV2.startsWith('v2:')).toBe(true)
      expect(ctV3.startsWith('v3:')).toBe(true)

      // Every generation still decrypts with its own retained key.
      expect(await provider.decrypt(ctV1)).toBe('era-1')
      expect(await provider.decrypt(ctV2)).toBe('era-2')
      expect(await provider.decrypt(ctV3)).toBe('era-3')
    })

    it('should encrypt new data with the new key after rotation', async () => {
      const newKey = generateKey()
      await provider.rotateKey(testKey, newKey)

      const ciphertext = await provider.encrypt('after-rotation')
      expect(ciphertext.startsWith('v2:')).toBe(true)

      // A fresh provider holding only the NEW key can read post-rotation
      // ciphertext (proving it was encrypted under the new key material)...
      const newOnly = createProvider({ key: newKey, keyVersion: 2 })
      expect(await newOnly.decrypt(ciphertext)).toBe('after-rotation')

      // ...but cannot read pre-rotation ciphertext it never had the key for.
      const oldCiphertext = 'v1:' + ciphertext.slice(3)
      await expect(newOnly.decrypt(oldCiphertext)).rejects.toThrow()
    })
  })

  describe('decrypt key-version selection', () => {
    it('should fail cleanly on a ciphertext missing the v{n} version prefix', async () => {
      // Structurally valid 4-part ciphertext but the first segment is not `v{n}`.
      const valid = await provider.encrypt('data')
      const noVersion = valid.replace(/^v\d+/, 'x9')

      await expect(provider.decrypt(noVersion)).rejects.toThrow(
        'missing or malformed key version prefix',
      )
    })

    it('should fail cleanly (not silently wrong) on an unknown key version', async () => {
      const ciphertext = await provider.encrypt('data')
      const unknownVersion = ciphertext.replace(/^v\d+/, 'v42')

      await expect(provider.decrypt(unknownVersion)).rejects.toThrow(
        'No encryption key available for key version 42',
      )
    })

    it('should seed prior keys so rotated ciphertext decrypts after reconstruction', async () => {
      // Data at rest from before a rotation, encrypted under the v1 key.
      const v1Only = createProvider({ key: testKey, keyVersion: 1 })
      const atRestV1 = await v1Only.encrypt('data-at-rest')
      expect(atRestV1.startsWith('v1:')).toBe(true)

      const key2 = generateKey()

      // A brand-new provider (fresh process, e.g. after a restart) that seeds
      // the historical key can still read the v1 ciphertext.
      const rebuilt = createProvider({
        key: key2,
        keyVersion: 2,
        priorKeys: [{ version: 1, key: testKey }],
      })
      expect(await rebuilt.decrypt(atRestV1)).toBe('data-at-rest')

      // Without the prior key, the same v1 ciphertext fails cleanly.
      const noPrior = createProvider({ key: key2, keyVersion: 2 })
      await expect(noPrior.decrypt(atRestV1)).rejects.toThrow(
        'No encryption key available for key version 1',
      )
    })
  })

  describe('pruneKeyVersions', () => {
    it('should retire old keys and leave later ciphertext undecryptable', async () => {
      const ctV1 = await provider.encrypt('old-era')
      const key2 = generateKey()
      await provider.rotateKey(testKey, key2)

      // Before prune, v1 still decrypts.
      expect(await provider.decrypt(ctV1)).toBe('old-era')

      const pruned = provider.pruneKeyVersions()
      expect(pruned).toEqual([1])

      // After prune, v1 fails cleanly; the current v2 key still works.
      await expect(provider.decrypt(ctV1)).rejects.toThrow(
        'No encryption key available for key version 1',
      )
      const ctV2 = await provider.encrypt('new-era')
      expect(await provider.decrypt(ctV2)).toBe('new-era')
    })

    it('should never prune the current key version', async () => {
      const key2 = generateKey()
      await provider.rotateKey(testKey, key2)

      // Asking to keep nothing must NOT drop the current version.
      const pruned = provider.pruneKeyVersions([])
      expect(pruned).toEqual([1])

      const ciphertext = await provider.encrypt('still-works')
      expect(await provider.decrypt(ciphertext)).toBe('still-works')
    })

    it('should retain explicitly-kept old versions during a staged migration', async () => {
      const ctV1 = await provider.encrypt('gen-1')
      const key2 = generateKey()
      await provider.rotateKey(testKey, key2)
      const ctV2 = await provider.encrypt('gen-2')
      const key3 = generateKey()
      await provider.rotateKey(key2, key3)

      // Keep v1 explicitly; only v2 should be pruned (v3 is current, always kept).
      const pruned = provider.pruneKeyVersions([1])
      expect(pruned).toEqual([2])

      // v1 retained, v2 gone, v3 (current) works.
      expect(await provider.decrypt(ctV1)).toBe('gen-1')
      await expect(provider.decrypt(ctV2)).rejects.toThrow(
        'No encryption key available for key version 2',
      )
      const ctV3 = await provider.encrypt('gen-3')
      expect(await provider.decrypt(ctV3)).toBe('gen-3')
    })
  })
})

describe('R93: construction and verify edges', () => {
  const key = randomBytes(32).toString('hex')

  it('refuses a keyVersion outside 0–65535 and a prior key at the current version', () => {
    expect(() => createProvider({ key, keyVersion: 70_000 })).toThrow(/0 to 65535/)
    expect(() => createProvider({ key, keyVersion: 1.5 })).toThrow(/0 to 65535/)
    expect(() => createProvider({ key, keyVersion: 2, priorKeys: [{ version: 2, key }] })).toThrow(
      /current keyVersion/,
    )
    expect(() =>
      createProvider({ key, keyVersion: 2, priorKeys: [{ version: 1, key }] }),
    ).not.toThrow()
  })

  it('verify() answers false, never throws, for a candidate of the same length in characters but more bytes', async () => {
    const p = createProvider({ key })
    const h = await p.hash('x')
    await expect(p.verify('x', 'é'.repeat(h.length))).resolves.toBe(false)
    await expect(p.verify('x', h)).resolves.toBe(true)
  })

  it('decrypt() rejects a ciphertext with extra segments', async () => {
    const p = createProvider({ key })
    const c = await p.encrypt('hello')
    await expect(p.decrypt(`${c}:extra`)).rejects.toThrow('Invalid ciphertext format')
  })
})

describe('R94: rotateKey picks a free version and the prior-key range is checked', () => {
  const k = (): string => randomBytes(32).toString('hex')

  it('rotates past a prior key that already holds the next version, so nothing is orphaned', async () => {
    const current = k()
    const prior = k()
    const p = createProvider({
      key: current,
      keyVersion: 1,
      priorKeys: [{ version: 2, key: prior }],
    })
    const sealedUnderPrior = await createProvider({ key: prior, keyVersion: 2 }).encrypt('old data')
    await p.rotateKey(current, k())
    // v2 still decrypts with the prior key; the new key took v3.
    await expect(p.decrypt(sealedUnderPrior)).resolves.toBe('old data')
    expect((await p.encrypt('new')).startsWith('v3:')).toBe(true)
  })

  it('R95-O-L5: rotates to exactly 65535, then refuses one more', async () => {
    const first = k()
    const second = k()
    const p = createProvider({ key: first, keyVersion: 65534 })
    await p.rotateKey(first, second)
    // 65535 is the last version the stream header can carry, and it is usable.
    expect((await p.encrypt('last')).startsWith('v65535:')).toBe(true)
    await expect(p.rotateKey(second, k())).rejects.toThrow(/no key version left/)
  })

  it('refuses to rotate past the header range, and a prior version outside it at construction', async () => {
    const current = k()
    const p = createProvider({ key: current, keyVersion: 65535 })
    await expect(p.rotateKey(current, k())).rejects.toThrow(/no key version left/)
    expect(() =>
      createProvider({ key: current, priorKeys: [{ version: 70_000, key: k() }] }),
    ).toThrow(/0 to 65535/)
  })
})
