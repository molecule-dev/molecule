import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EncryptionProvider } from '@molecule/api-encryption'

import * as entry from '../index.js'
import { createProvider, type WebCryptoAesConfig } from '../provider.js'

const WIRE_FORMAT = /^v(\d{1,5}):([a-f0-9]{24}):([a-f0-9]{32}):((?:[a-f0-9]{2})*)$/
const KEY_ERROR = /64-digit hexadecimal key/
const VERSION_ERROR = /integer from 0 to 65535/
const FORMAT_ERROR = 'Invalid AES ciphertext format.'
const UNKNOWN_VERSION_ERROR = 'The ciphertext key version is unavailable.'

/** Text outside ASCII, built from code points so this file stays ASCII-only. */
const UNICODE = {
  accents: String.fromCodePoint(0xe9, 0xe0, 0xfc, 0xf6, 0xf1),
  cjk: String.fromCodePoint(0x65e5, 0x672c, 0x8a9e, 0x4e2d, 0x6587),
  emoji: String.fromCodePoint(0x1f600, 0x1f680, 0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467),
  rtl: String.fromCodePoint(0x645, 0x631, 0x62d, 0x628, 0x627),
  combining: `e${String.fromCodePoint(0x301)}a${String.fromCodePoint(0x308)}`,
  bom: String.fromCodePoint(0xfeff),
}

/**
 * Generates a random 256-bit key in the hexadecimal form the bond requires.
 * @returns A 64-digit lowercase hexadecimal key.
 */
const generateKey = (): string => randomBytes(32).toString('hex')

/**
 * Splits a field ciphertext into its four wire-format segments.
 * @param ciphertext - A `v<version>:<iv>:<tag>:<body>` string.
 * @returns The named segments.
 */
const segments = (
  ciphertext: string,
): { version: string; iv: string; tag: string; body: string } => {
  const [version = '', iv = '', tag = '', body = ''] = ciphertext.split(':')
  return { version, iv, tag, body }
}

/**
 * Joins wire-format segments back into a field ciphertext.
 * @param value - The segments to join.
 * @param value.version - The `v<number>` prefix.
 * @param value.iv - The hexadecimal nonce.
 * @param value.tag - The hexadecimal authentication tag.
 * @param value.body - The hexadecimal encrypted bytes.
 * @returns The field ciphertext.
 */
const join = (value: { version: string; iv: string; tag: string; body: string }): string =>
  `${value.version}:${value.iv}:${value.tag}:${value.body}`

/**
 * Flips the lowest bit of the first byte of a hexadecimal string.
 * @param value - Hexadecimal bytes.
 * @returns The same bytes with one bit changed.
 */
const flipBit = (value: string): string =>
  (Number.parseInt(value.slice(0, 2), 16) ^ 1).toString(16).padStart(2, '0') + value.slice(2)

/**
 * Encrypts with `node:crypto`, as an oracle independent of Web Crypto.
 * @param key - The 64-digit hexadecimal key.
 * @param plaintext - The text to encrypt.
 * @param options - The key version label and the authenticated context.
 * @param options.version - The key version to label the ciphertext with.
 * @param options.context - Additional authenticated data.
 * @returns A field ciphertext in the bond's wire format.
 */
const nodeEncrypt = (
  key: string,
  plaintext: string,
  options: { version?: number; context?: string } = {},
): string => {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
  if (options.context) cipher.setAAD(Buffer.from(options.context, 'utf8'))
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return join({
    version: `v${options.version ?? 1}`,
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    body: body.toString('hex'),
  })
}

/**
 * Decrypts with `node:crypto`, as an oracle independent of Web Crypto.
 * @param key - The 64-digit hexadecimal key.
 * @param ciphertext - A field ciphertext in the bond's wire format.
 * @param context - Additional authenticated data.
 * @returns The plaintext.
 */
const nodeDecrypt = (key: string, ciphertext: string, context?: string): string => {
  const { iv, tag, body } = segments(ciphertext)
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(iv, 'hex'))
  decipher.setAuthTag(Buffer.from(tag, 'hex'))
  if (context) decipher.setAAD(Buffer.from(context, 'utf8'))
  return Buffer.concat([decipher.update(Buffer.from(body, 'hex')), decipher.final()]).toString(
    'utf8',
  )
}

describe('@molecule/api-encryption-webcrypto', () => {
  let key: string
  let provider: EncryptionProvider

  beforeEach(() => {
    vi.resetAllMocks()
    key = generateKey()
    provider = createProvider({ key })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  describe('module surface', () => {
    it('exports createProvider from the package entry', () => {
      expect(entry.createProvider).toBe(createProvider)
    })

    it('implements every required EncryptionProvider method', () => {
      const typed: EncryptionProvider = createProvider({ key })

      expect(typeof typed.encrypt).toBe('function')
      expect(typeof typed.decrypt).toBe('function')
      expect(typeof typed.hash).toBe('function')
      expect(typeof typed.verify).toBe('function')
      expect(typeof typed.rotateKey).toBe('function')
    })

    it('returns a promise from every method', async () => {
      const results = [
        provider.encrypt('value'),
        provider.hash('value'),
        provider.verify('value', 'not-a-hash'),
        provider.rotateKey(key, generateKey()),
      ]

      for (const result of results) expect(result).toBeInstanceOf(Promise)
      await Promise.all(results)
    })

    it('keeps separate state per provider instance', async () => {
      const other = createProvider({ key })

      await provider.rotateKey(key, generateKey())

      expect(await provider.encrypt('value')).toMatch(/^v2:/)
      expect(await other.encrypt('value')).toMatch(/^v1:/)
    })
  })

  describe('key configuration', () => {
    it.each([
      ['an empty key', ''],
      ['a short key', 'abcd'],
      ['63 hexadecimal digits', 'a'.repeat(63)],
      ['65 hexadecimal digits', 'a'.repeat(65)],
      ['64 characters that are not hexadecimal', 'g'.repeat(64)],
      ['a key followed by a newline', `${'a'.repeat(64)}\n`],
      ['a key with leading whitespace', ` ${'a'.repeat(63)}`],
      ['a 0x-prefixed key', `0x${'a'.repeat(62)}`],
      ['a base64 key', randomBytes(32).toString('base64')],
    ])('rejects %s', (_label, invalid) => {
      expect(() => createProvider({ key: invalid })).toThrow(KEY_ERROR)
    })

    it('does not fall back to an environment variable when the key is missing', () => {
      vi.stubEnv('ENCRYPTION_KEY', generateKey())
      vi.stubEnv('AES_KEY', generateKey())

      expect(() => createProvider({ key: '' })).toThrow(KEY_ERROR)
    })

    it('rejects a configuration object that has no key at all', () => {
      const config: WebCryptoAesConfig = { key: '' }
      Reflect.deleteProperty(config, 'key')

      expect(() => createProvider(config)).toThrow(KEY_ERROR)
    })

    it('reads an uppercase key as the same key as its lowercase form', async () => {
      const upper = createProvider({ key: key.toUpperCase() })

      const ciphertext = await upper.encrypt('same key')

      expect(await provider.decrypt(ciphertext)).toBe('same key')
      expect(nodeDecrypt(key, ciphertext)).toBe('same key')
    })

    it.each([undefined, 'aes-256-gcm'])('accepts the algorithm %s', async (algorithm) => {
      const configured = createProvider({ key, algorithm })

      expect(await configured.decrypt(await configured.encrypt('value'))).toBe('value')
    })

    it.each(['aes-256-cbc', 'aes-128-gcm', 'AES-256-GCM', 'chacha20-poly1305', ''])(
      'rejects the algorithm "%s"',
      (algorithm) => {
        expect(() => createProvider({ key, algorithm })).toThrow(/supports AES-256-GCM/)
      },
    )

    it('labels ciphertext with version 1 by default', async () => {
      expect(segments(await provider.encrypt('value')).version).toBe('v1')
    })

    it.each([0, 5, 65535])('labels ciphertext with the configured version %i', async (version) => {
      const configured = createProvider({ key, keyVersion: version })

      const ciphertext = await configured.encrypt('value')

      expect(segments(ciphertext).version).toBe(`v${version}`)
      expect(await configured.decrypt(ciphertext)).toBe('value')
    })

    it.each([-1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects the key version %s',
      (version) => {
        expect(() => createProvider({ key, keyVersion: version })).toThrow(VERSION_ERROR)
      },
    )
  })

  describe('prior keys', () => {
    it('decrypts ciphertext written under an earlier key version', async () => {
      const oldKey = generateKey()
      const before = await createProvider({ key: oldKey, keyVersion: 1 }).encrypt('old row')
      const after = createProvider({
        key,
        keyVersion: 2,
        priorKeys: [{ version: 1, key: oldKey }],
      })

      expect(await after.decrypt(before)).toBe('old row')
      expect(segments(await after.encrypt('new row')).version).toBe('v2')
    })

    it('encrypts with the active key only, never with a prior key', async () => {
      const oldKey = generateKey()
      const configured = createProvider({ key, priorKeys: [{ version: 0, key: oldKey }] })

      const ciphertext = await configured.encrypt('value')

      expect(nodeDecrypt(key, ciphertext)).toBe('value')
      expect(() => nodeDecrypt(oldKey, ciphertext)).toThrow()
    })

    it('cannot read a prior version it was not given', async () => {
      const before = await createProvider({ key: generateKey(), keyVersion: 1 }).encrypt('old')
      const after = createProvider({ key, keyVersion: 2 })

      await expect(after.decrypt(before)).rejects.toThrow(UNKNOWN_VERSION_ERROR)
    })

    it('rejects a malformed prior key', () => {
      expect(() => createProvider({ key, priorKeys: [{ version: 2, key: 'short' }] })).toThrow(
        KEY_ERROR,
      )
    })

    it.each([-1, 65536, 2.5, Number.NaN])('rejects the prior key version %s', (version) => {
      expect(() => createProvider({ key, priorKeys: [{ version, key: generateKey() }] })).toThrow(
        VERSION_ERROR,
      )
    })

    it('rejects a prior key that reuses the active version', () => {
      expect(() =>
        createProvider({ key, keyVersion: 3, priorKeys: [{ version: 3, key: generateKey() }] }),
      ).toThrow('Duplicate AES key version.')
    })

    it('rejects two prior keys with the same version', () => {
      expect(() =>
        createProvider({
          key,
          keyVersion: 3,
          priorKeys: [
            { version: 1, key: generateKey() },
            { version: 1, key: generateKey() },
          ],
        }),
      ).toThrow('Duplicate AES key version.')
    })
  })

  describe('encrypt and decrypt', () => {
    it.each([
      ['ASCII text', 'hello world'],
      ['an empty string', ''],
      ['whitespace and control characters', ' \t\r\n\0 trailing '],
      ['JSON', JSON.stringify({ ssn: '078-05-1120', nested: { list: [1, 2, 3] } })],
      ['text that looks like the wire format', 'v1:aa:bb:cc'],
      ['accented Latin text', UNICODE.accents],
      ['CJK text', UNICODE.cjk],
      ['emoji with joiners', UNICODE.emoji],
      ['right-to-left text', UNICODE.rtl],
      ['combining marks', UNICODE.combining],
      ['mixed scripts', `${UNICODE.accents} ${UNICODE.cjk} ${UNICODE.emoji} ${UNICODE.rtl}`],
    ])('round-trips %s', async (_label, plaintext) => {
      const ciphertext = await provider.encrypt(plaintext)

      expect(ciphertext).toMatch(WIRE_FORMAT)
      expect(await provider.decrypt(ciphertext)).toBe(plaintext)
    })

    it('round-trips a 1 MiB payload', async () => {
      const plaintext = randomBytes(512 * 1024).toString('hex')

      const ciphertext = await provider.encrypt(plaintext)

      expect(segments(ciphertext).body).toHaveLength(plaintext.length * 2)
      expect(await provider.decrypt(ciphertext)).toBe(plaintext)
    })

    it('keeps a leading byte order mark in the plaintext', async () => {
      const plaintext = `${UNICODE.bom}id,name\n1,Ada`

      const decrypted = await provider.decrypt(await provider.encrypt(plaintext))

      expect(decrypted).toBe(plaintext)
      expect(decrypted.codePointAt(0)).toBe(0xfeff)
      expect(await provider.decrypt(nodeEncrypt(key, plaintext))).toBe(plaintext)
    })

    it('writes v<version>:<12-byte iv>:<16-byte tag>:<body> in lowercase hexadecimal', async () => {
      const { version, iv, tag, body } = segments(await provider.encrypt('hello'))

      expect(version).toBe('v1')
      expect(iv).toMatch(/^[a-f0-9]{24}$/)
      expect(tag).toMatch(/^[a-f0-9]{32}$/)
      expect(body).toMatch(/^[a-f0-9]{10}$/)
    })

    it('sizes the body by UTF-8 bytes, not by characters', async () => {
      const plaintext = `${UNICODE.cjk}${UNICODE.emoji}`

      const { body } = segments(await provider.encrypt(plaintext))

      expect(body).toHaveLength(Buffer.byteLength(plaintext, 'utf8') * 2)
    })

    it('does not leave the plaintext readable in the ciphertext', async () => {
      const plaintext = 'card 4111 1111 1111 1111'

      const ciphertext = await provider.encrypt(plaintext)

      expect(ciphertext).not.toContain(plaintext)
      expect(segments(ciphertext).body).not.toBe(Buffer.from(plaintext, 'utf8').toString('hex'))
    })

    it('authenticates an empty plaintext even though its body is empty', async () => {
      const ciphertext = await provider.encrypt('')
      const parts = segments(ciphertext)

      expect(parts.body).toBe('')
      await expect(
        provider.decrypt(join({ ...parts, tag: flipBit(parts.tag) })),
      ).rejects.toMatchObject({ name: 'OperationError' })
    })
  })

  describe('authenticated context', () => {
    it.each([
      ['an ASCII context', 'user:42'],
      ['a non-ASCII context', `tenant:${UNICODE.cjk}`],
    ])('round-trips with %s', async (_label, context) => {
      const ciphertext = await provider.encrypt('sensitive', context)

      expect(await provider.decrypt(ciphertext, context)).toBe('sensitive')
    })

    it('rejects a different context', async () => {
      const ciphertext = await provider.encrypt('sensitive', 'user:42')

      await expect(provider.decrypt(ciphertext, 'user:43')).rejects.toMatchObject({
        name: 'OperationError',
      })
    })

    it('rejects a missing context when one was used to encrypt', async () => {
      const ciphertext = await provider.encrypt('sensitive', 'user:42')

      await expect(provider.decrypt(ciphertext)).rejects.toMatchObject({ name: 'OperationError' })
    })

    it('rejects a context when none was used to encrypt', async () => {
      const ciphertext = await provider.encrypt('sensitive')

      await expect(provider.decrypt(ciphertext, 'user:42')).rejects.toMatchObject({
        name: 'OperationError',
      })
    })

    it('treats an empty context as no context', async () => {
      const withEmpty = await provider.encrypt('sensitive', '')
      const withNone = await provider.encrypt('sensitive')

      expect(await provider.decrypt(withEmpty)).toBe('sensitive')
      expect(await provider.decrypt(withNone, '')).toBe('sensitive')
    })
  })

  describe('nonce', () => {
    it('produces a distinct ciphertext every time the same plaintext is encrypted', async () => {
      const ciphertexts = await Promise.all(
        Array.from({ length: 200 }, () => provider.encrypt('same input')),
      )

      expect(new Set(ciphertexts).size).toBe(200)
      expect(new Set(ciphertexts.map((ciphertext) => segments(ciphertext).iv)).size).toBe(200)
      expect(new Set(ciphertexts.map((ciphertext) => segments(ciphertext).body)).size).toBe(200)
    })

    it('draws a fresh 12-byte nonce from crypto.getRandomValues for each call', async () => {
      const random = vi.spyOn(globalThis.crypto, 'getRandomValues')

      const first = await provider.encrypt('value')
      const second = await provider.encrypt('value')

      expect(random).toHaveBeenCalledTimes(2)
      const drawn = random.mock.results.map((result) => {
        const value: unknown = result.value
        if (!(value instanceof Uint8Array)) throw new Error('Expected a Uint8Array nonce.')
        expect(value.byteLength).toBe(12)
        return Buffer.from(value).toString('hex')
      })
      expect(drawn).toEqual([segments(first).iv, segments(second).iv])
    })
  })

  describe('compatibility with node:crypto AES-256-GCM', () => {
    it.each([
      ['ASCII text', 'hello world', undefined],
      ['an empty string', '', undefined],
      ['mixed scripts', `${UNICODE.accents}${UNICODE.cjk}${UNICODE.emoji}`, undefined],
      ['text with a context', 'bound to a row', 'users:42:ssn'],
    ])('lets node:crypto decrypt %s written by the bond', async (_label, plaintext, context) => {
      const ciphertext = await provider.encrypt(plaintext, context)

      expect(nodeDecrypt(key, ciphertext, context)).toBe(plaintext)
    })

    it.each([
      ['ASCII text', 'hello world', undefined],
      ['an empty string', '', undefined],
      ['mixed scripts', `${UNICODE.accents}${UNICODE.cjk}${UNICODE.emoji}`, undefined],
      ['text with a context', 'bound to a row', 'users:42:ssn'],
    ])('decrypts %s written by node:crypto', async (_label, plaintext, context) => {
      const ciphertext = nodeEncrypt(key, plaintext, { context })

      expect(await provider.decrypt(ciphertext, context)).toBe(plaintext)
    })

    it('decrypts the published AES-256-GCM test vectors for an all-zero key', async () => {
      const zeroKey = createProvider({ key: '0'.repeat(64) })
      const iv = '0'.repeat(24)

      expect(await zeroKey.decrypt(`v1:${iv}:530f8afbc74536b9a963b4f1c4cb738b:`)).toBe('')
      expect(
        await zeroKey.decrypt(
          `v1:${iv}:d0d1c8a799996bf0265b98b5d48ab919:cea7403d4d606b6e074ec5d3baf39d18`,
        ),
      ).toBe('\0'.repeat(16))
    })
  })

  describe('tamper detection', () => {
    let ciphertext: string

    beforeEach(async () => {
      ciphertext = await provider.encrypt('transfer 100 to account 42')
    })

    it.each(['iv', 'tag', 'body'] as const)(
      'rejects a single flipped bit in the %s',
      async (part) => {
        const parts = segments(ciphertext)
        const tampered = join({ ...parts, [part]: flipBit(parts[part]) })

        await expect(provider.decrypt(tampered)).rejects.toMatchObject({ name: 'OperationError' })
      },
    )

    it('rejects a body with every byte replaced', async () => {
      const parts = segments(ciphertext)
      const tampered = join({ ...parts, body: 'ff'.repeat(parts.body.length / 2) })

      await expect(provider.decrypt(tampered)).rejects.toMatchObject({ name: 'OperationError' })
    })

    it('rejects a truncated body', async () => {
      const parts = segments(ciphertext)
      const tampered = join({ ...parts, body: parts.body.slice(0, -2) })

      await expect(provider.decrypt(tampered)).rejects.toMatchObject({ name: 'OperationError' })
    })

    it('rejects a body with an appended byte', async () => {
      const parts = segments(ciphertext)

      await expect(
        provider.decrypt(join({ ...parts, body: `${parts.body}00` })),
      ).rejects.toMatchObject({ name: 'OperationError' })
    })

    it('rejects an all-zero authentication tag', async () => {
      const parts = segments(ciphertext)

      await expect(provider.decrypt(join({ ...parts, tag: '0'.repeat(32) }))).rejects.toMatchObject(
        { name: 'OperationError' },
      )
    })

    it('rejects the tag of one ciphertext attached to the body of another', async () => {
      const first = segments(ciphertext)
      const second = segments(await provider.encrypt('transfer 999 to account 13'))

      await expect(provider.decrypt(join({ ...first, body: second.body }))).rejects.toMatchObject({
        name: 'OperationError',
      })
      await expect(provider.decrypt(join({ ...first, tag: second.tag }))).rejects.toMatchObject({
        name: 'OperationError',
      })
    })

    it('rejects ciphertext written under a different key', async () => {
      const other = createProvider({ key: generateKey() })

      await expect(other.decrypt(ciphertext)).rejects.toMatchObject({ name: 'OperationError' })
    })

    it('rejects ciphertext relabeled to another key version in the keyring', async () => {
      const keyring = createProvider({
        key,
        keyVersion: 1,
        priorKeys: [{ version: 2, key: generateKey() }],
      })
      const parts = segments(ciphertext)

      expect(await keyring.decrypt(ciphertext)).toBe('transfer 100 to account 42')
      await expect(keyring.decrypt(join({ ...parts, version: 'v2' }))).rejects.toMatchObject({
        name: 'OperationError',
      })
    })

    it.each(['v2', 'v0', 'v65535', 'v99999'])(
      'rejects ciphertext relabeled to the unknown version %s',
      async (version) => {
        const parts = segments(ciphertext)

        await expect(provider.decrypt(join({ ...parts, version }))).rejects.toThrow(
          UNKNOWN_VERSION_ERROR,
        )
      },
    )
  })

  describe('malformed ciphertext', () => {
    it.each([
      ['an empty string', ''],
      ['plain text', 'not-valid-ciphertext'],
      ['a version alone', 'v1'],
      ['short segments', 'v1:aa:bb:cc'],
      ['base64 text', randomBytes(48).toString('base64')],
    ])('rejects %s', async (_label, malformed) => {
      await expect(provider.decrypt(malformed)).rejects.toThrow(FORMAT_ERROR)
    })

    it.each([
      ['no version prefix', (c: string) => c.slice(1)],
      ['an uppercase version prefix', (c: string) => `V${c.slice(1)}`],
      ['an empty version', (c: string) => join({ ...segments(c), version: 'v' })],
      ['a negative version', (c: string) => join({ ...segments(c), version: 'v-1' })],
      ['a fractional version', (c: string) => join({ ...segments(c), version: 'v1.5' })],
      ['a six-digit version', (c: string) => join({ ...segments(c), version: 'v100000' })],
      ['an 11-byte iv', (c: string) => join({ ...segments(c), iv: segments(c).iv.slice(2) })],
      ['a 13-byte iv', (c: string) => join({ ...segments(c), iv: `${segments(c).iv}00` })],
      ['a 15-byte tag', (c: string) => join({ ...segments(c), tag: segments(c).tag.slice(2) })],
      ['a 17-byte tag', (c: string) => join({ ...segments(c), tag: `${segments(c).tag}00` })],
      [
        'a missing tag',
        (c: string) => `${segments(c).version}:${segments(c).iv}:${segments(c).body}`,
      ],
      ['half a byte in the body', (c: string) => `${c}a`],
      ['a non-hexadecimal body', (c: string) => join({ ...segments(c), body: 'zz' })],
      ['uppercase hexadecimal', (c: string) => `v1${c.slice(2).toUpperCase()}`],
      ['an extra segment', (c: string) => `${c}:00`],
      ['leading whitespace', (c: string) => ` ${c}`],
      ['a trailing newline', (c: string) => `${c}\n`],
    ])('rejects %s', async (_label, corrupt) => {
      const ciphertext = await provider.encrypt('value')

      expect(await provider.decrypt(ciphertext)).toBe('value')
      await expect(provider.decrypt(corrupt(ciphertext))).rejects.toThrow(FORMAT_ERROR)
    })
  })

  describe('hash', () => {
    it.each([
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ])('returns the published SHA-256 digest of "%s"', async (data, digest) => {
      expect(await provider.hash(data)).toBe(digest)
    })

    it.each([
      ['ASCII text', 'user@example.com'],
      ['mixed scripts', `${UNICODE.accents}${UNICODE.cjk}${UNICODE.emoji}`],
      ['a long value', 'x'.repeat(100_000)],
    ])('matches node:crypto SHA-256 for %s', async (_label, data) => {
      expect(await provider.hash(data)).toBe(
        createHash('sha256').update(data, 'utf8').digest('hex'),
      )
    })

    it('is deterministic and does not depend on the encryption key', async () => {
      const other = createProvider({ key: generateKey() })

      expect(await provider.hash('lookup')).toBe(await provider.hash('lookup'))
      expect(await other.hash('lookup')).toBe(await provider.hash('lookup'))
    })

    it('returns different digests for different inputs', async () => {
      expect(await provider.hash('input-a')).not.toBe(await provider.hash('input-b'))
      expect(await provider.hash('Input')).not.toBe(await provider.hash('input'))
    })
  })

  describe('verify', () => {
    it('accepts data that matches its digest', async () => {
      expect(await provider.verify('lookup', await provider.hash('lookup'))).toBe(true)
      expect(await provider.verify('', await provider.hash(''))).toBe(true)
      expect(await provider.verify(UNICODE.emoji, await provider.hash(UNICODE.emoji))).toBe(true)
    })

    it('accepts a digest computed by node:crypto', async () => {
      const digest = createHash('sha256').update('lookup', 'utf8').digest('hex')

      expect(await provider.verify('lookup', digest)).toBe(true)
    })

    it('rejects data that does not match the digest', async () => {
      const digest = await provider.hash('lookup')

      expect(await provider.verify('Lookup', digest)).toBe(false)
      expect(await provider.verify('lookup ', digest)).toBe(false)
      expect(await provider.verify('lookup', flipBit(digest))).toBe(false)
      expect(
        await provider.verify('lookup', digest.slice(0, -1) + (digest.endsWith('0') ? '1' : '0')),
      ).toBe(false)
    })

    it.each([
      ['an empty string', ''],
      ['plain text', 'not-a-hash'],
      ['63 hexadecimal digits', 'a'.repeat(63)],
      ['65 hexadecimal digits', 'a'.repeat(65)],
      ['64 characters that are not hexadecimal', 'z'.repeat(64)],
      ['64 multi-byte characters', UNICODE.accents.slice(0, 1).repeat(64)],
    ])('returns false, without throwing, for %s', async (_label, malformed) => {
      await expect(provider.verify('lookup', malformed)).resolves.toBe(false)
    })

    it('returns false for a correct digest with surrounding text or in uppercase', async () => {
      const digest = await provider.hash('lookup')

      expect(await provider.verify('lookup', `${digest}\n`)).toBe(false)
      expect(await provider.verify('lookup', ` ${digest}`)).toBe(false)
      expect(await provider.verify('lookup', digest.toUpperCase())).toBe(false)
    })
  })

  describe('rotateKey', () => {
    it('encrypts under the next version and still decrypts earlier ciphertext', async () => {
      const newKey = generateKey()
      const before = await provider.encrypt('written before')

      await provider.rotateKey(key, newKey)
      const after = await provider.encrypt('written after')

      expect(segments(after).version).toBe('v2')
      expect(nodeDecrypt(newKey, after)).toBe('written after')
      expect(await provider.decrypt(after)).toBe('written after')
      expect(await provider.decrypt(before)).toBe('written before')
    })

    it('keeps every earlier key readable across several rotations', async () => {
      const second = generateKey()
      const third = generateKey()
      const first = await provider.encrypt('one')

      await provider.rotateKey(key, second)
      const afterFirst = await provider.encrypt('two')
      await provider.rotateKey(second, third)
      const afterSecond = await provider.encrypt('three')

      expect(segments(afterFirst).version).toBe('v2')
      expect(segments(afterSecond).version).toBe('v3')
      expect(await provider.decrypt(first)).toBe('one')
      expect(await provider.decrypt(afterFirst)).toBe('two')
      expect(await provider.decrypt(afterSecond)).toBe('three')
    })

    it('rejects an old key that is not the current key and changes nothing', async () => {
      await expect(provider.rotateKey(generateKey(), generateKey())).rejects.toThrow(
        'Old key does not match the current key.',
      )

      const ciphertext = await provider.encrypt('value')
      expect(segments(ciphertext).version).toBe('v1')
      expect(nodeDecrypt(key, ciphertext)).toBe('value')
    })

    it('rejects a key that was current before the last rotation', async () => {
      const second = generateKey()
      await provider.rotateKey(key, second)

      await expect(provider.rotateKey(key, generateKey())).rejects.toThrow(
        'Old key does not match the current key.',
      )
      expect(segments(await provider.encrypt('value')).version).toBe('v2')
    })

    it.each(['', 'not-hex', 'a'.repeat(63), 'g'.repeat(64)])(
      'rejects the malformed old key "%s"',
      async (oldKey) => {
        await expect(provider.rotateKey(oldKey, generateKey())).rejects.toThrow(KEY_ERROR)
      },
    )

    it.each(['', 'not-hex', 'a'.repeat(63), 'g'.repeat(64)])(
      'rejects the malformed new key "%s" before it becomes current',
      async (newKey) => {
        await expect(provider.rotateKey(key, newKey)).rejects.toThrow(KEY_ERROR)

        const ciphertext = await provider.encrypt('value')
        expect(segments(ciphertext).version).toBe('v1')
        expect(nodeDecrypt(key, ciphertext)).toBe('value')
        await expect(provider.rotateKey(key, generateKey())).resolves.toBeUndefined()
      },
    )

    it('accepts the old key in a different letter case', async () => {
      await expect(provider.rotateKey(key.toUpperCase(), generateKey())).resolves.toBeUndefined()

      expect(segments(await provider.encrypt('value')).version).toBe('v2')
    })

    it('continues after the highest version in the keyring, prior keys included', async () => {
      const configured = createProvider({
        key,
        keyVersion: 3,
        priorKeys: [
          { version: 7, key: generateKey() },
          { version: 1, key: generateKey() },
        ],
      })

      await configured.rotateKey(key, generateKey())

      expect(segments(await configured.encrypt('value')).version).toBe('v8')
    })

    it('refuses to rotate past version 65535 and keeps the current key', async () => {
      const configured = createProvider({ key, keyVersion: 65535 })

      await expect(configured.rotateKey(key, generateKey())).rejects.toThrow(VERSION_ERROR)

      const ciphertext = await configured.encrypt('value')
      expect(segments(ciphertext).version).toBe('v65535')
      expect(nodeDecrypt(key, ciphertext)).toBe('value')
    })

    it('labels an encryption started before a rotation with the key it used', async () => {
      const newKey = generateKey()

      const pending = provider.encrypt('in flight')
      await provider.rotateKey(key, newKey)
      const ciphertext = await pending

      expect(segments(ciphertext).version).toBe('v1')
      expect(nodeDecrypt(key, ciphertext)).toBe('in flight')
      expect(await provider.decrypt(ciphertext)).toBe('in flight')
    })

    it('makes ciphertext from the new key unreadable to a provider holding only the old key', async () => {
      const newKey = generateKey()
      const stale = createProvider({ key })

      await provider.rotateKey(key, newKey)
      const after = await provider.encrypt('written after')

      await expect(stale.decrypt(after)).rejects.toThrow(UNKNOWN_VERSION_ERROR)
      const restarted = createProvider({
        key: newKey,
        keyVersion: 2,
        priorKeys: [{ version: 1, key }],
      })
      expect(await restarted.decrypt(after)).toBe('written after')
    })
  })
})
