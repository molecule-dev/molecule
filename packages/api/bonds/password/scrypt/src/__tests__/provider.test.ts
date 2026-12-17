import { scryptSync } from 'node:crypto'

import type * as NobleScrypt from '@noble/hashes/scrypt.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import type * as Bcrypt from 'bcryptjs'
import { compare as bcryptCompare, hashSync as bcryptHashSync } from 'bcryptjs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PasswordProvider } from '@molecule/api-password'

import * as entry from '../index.js'
import { provider } from '../provider.js'

// Both key derivation functions run for real; the wrappers only record calls.
vi.mock('@noble/hashes/scrypt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NobleScrypt>()
  return { ...actual, scryptAsync: vi.fn(actual.scryptAsync) }
})
vi.mock('bcryptjs', async (importOriginal) => {
  const actual = await importOriginal<typeof Bcrypt>()
  return { ...actual, compare: vi.fn(actual.compare) }
})

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const scryptCalls = vi.mocked(scryptAsync)
const bcryptCalls = vi.mocked(bcryptCompare)

const PASSWORD = 'correct horse battery staple'
const PREFIX = '$scrypt$32768$8$3$'
const SCRYPT_HASH = /^\$scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/
const PROFILE = { N: 32768, r: 8, p: 3, dkLen: 32, maxmem: 40 * 1024 * 1024 }

/** Text outside ASCII, built from code points so this file stays ASCII-only. */
const UNICODE_PASSWORD = String.fromCodePoint(0x70, 0xe4, 0x73, 0x73, 0x65e5, 0x672c, 0x1f511)

/** Hashes of PASSWORD written by bcryptjs at the costs the Node provider has used. */
const BCRYPT_COST_12 = '$2b$12$Nsu0n5cVA28wS11nJV.X3OWOuGjVb6s7Y673VicizQLU323LO733q'
const BCRYPT_COST_10 = '$2b$10$qBe56XTKY5y9wRnUeRt2X.z43Y46.FVsmO4Fsr1qrJeWVI6eQh1p6'

/** Published `$2a$` vectors from the OpenBSD and John the Ripper test suites. */
const BCRYPT_2A_VECTORS: Array<[password: string, hash: string]> = [
  ['U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'],
  ['U*U*', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.VGOzA784oUp/Z0DY336zx7pLYAy0lwK'],
  ['U*U*U', '$2a$05$XXXXXXXXXXXXXXXXXXXXXOAcXxm9kjPGEMsLznoKqmqw7tc8WCx4a'],
  ['', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.7uG0VCzI2bS7j6ymqJi9CdcdxiRTWNy'],
]

/**
 * Splits a scrypt hash written by the provider into its salt and derived key.
 * @param hash - A `$scrypt$32768$8$3$<salt>$<key>` string.
 * @returns The hexadecimal salt and key.
 */
const parse = (hash: string): { salt: string; key: string } => {
  const match = SCRYPT_HASH.exec(hash)
  if (!match) throw new Error(`Not a scrypt hash: ${hash}`)
  const [, salt = '', key = ''] = match
  return { salt, key }
}

/**
 * Derives a key with `node:crypto` scrypt, as an oracle independent of the bond.
 * @param password - The password to derive from.
 * @param salt - The hexadecimal salt.
 * @returns The hexadecimal derived key.
 */
const nodeScrypt = (password: string, salt: string): string =>
  scryptSync(password, Buffer.from(salt, 'hex'), PROFILE.dkLen, {
    N: PROFILE.N,
    r: PROFILE.r,
    p: PROFILE.p,
    maxmem: 64 * 1024 * 1024,
  }).toString('hex')

/**
 * Changes the first hexadecimal digit of a string.
 * @param value - Hexadecimal digits.
 * @returns The same digits with the first one replaced.
 */
const changeFirstDigit = (value: string): string =>
  (value.startsWith('0') ? '1' : '0') + value.slice(1)

describe('@molecule/api-password-scrypt', () => {
  let storedHash: string

  beforeAll(async () => {
    storedHash = await provider.hash(PASSWORD)
  })

  beforeEach(() => {
    vi.resetAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('module surface', () => {
    it('exports the provider from the package entry', () => {
      expect(entry.provider).toBe(provider)
    })

    it('implements the PasswordProvider methods', () => {
      const typed: PasswordProvider = provider

      expect(typeof typed.hash).toBe('function')
      expect(typeof typed.compare).toBe('function')
    })
  })

  describe('hash', () => {
    it('writes $scrypt$<N>$<r>$<p>$<16-byte salt>$<32-byte key> in lowercase hexadecimal', () => {
      expect(storedHash).toMatch(SCRYPT_HASH)
      expect(storedHash.startsWith(PREFIX)).toBe(true)
      expect(storedHash).toHaveLength(PREFIX.length + 32 + 1 + 64)
    })

    it('does not contain the password', () => {
      expect(storedHash).not.toContain(PASSWORD)
      expect(storedHash).not.toContain(Buffer.from(PASSWORD, 'utf8').toString('hex'))
    })

    it('derives the key with the fixed memory-hard profile and a 16-byte salt', async () => {
      const hash = await provider.hash(PASSWORD)

      expect(scryptCalls).toHaveBeenCalledTimes(1)
      const [password, salt, options] = scryptCalls.mock.calls[0] ?? []
      expect(password).toBe(PASSWORD)
      expect(salt).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(salt instanceof Uint8Array ? salt : []).toString('hex')).toBe(
        parse(hash).salt,
      )
      expect(options).toEqual(PROFILE)
      expect(bcryptCalls).not.toHaveBeenCalled()
    })

    it('draws the salt from crypto.getRandomValues', async () => {
      const random = vi.spyOn(globalThis.crypto, 'getRandomValues')

      const hash = await provider.hash(PASSWORD)

      expect(random).toHaveBeenCalledTimes(1)
      const drawn: unknown = random.mock.results[0]?.value
      if (!(drawn instanceof Uint8Array)) throw new Error('Expected a Uint8Array salt.')
      expect(drawn.byteLength).toBe(16)
      expect(Buffer.from(drawn).toString('hex')).toBe(parse(hash).salt)
    })

    it('uses a new salt for every hash of the same password', async () => {
      const second = await provider.hash(PASSWORD)

      expect(second).not.toBe(storedHash)
      expect(parse(second).salt).not.toBe(parse(storedHash).salt)
      expect(parse(second).key).not.toBe(parse(storedHash).key)
      expect(await provider.compare(PASSWORD, second)).toBe(true)
    })

    it('derives the same key as node:crypto scrypt for its salt', () => {
      const { salt, key } = parse(storedHash)

      expect(nodeScrypt(PASSWORD, salt)).toBe(key)
    })

    it.each([4, 10, 12, 31])('keeps the fixed profile when given the cost %i', async (rounds) => {
      const hash = await provider.hash(PASSWORD, rounds)

      expect(hash).toMatch(SCRYPT_HASH)
      expect(scryptCalls.mock.calls[0]?.[2]).toEqual(PROFILE)
      expect(nodeScrypt(PASSWORD, parse(hash).salt)).toBe(parse(hash).key)
    })
  })

  describe('compare', () => {
    it('accepts the password a hash was made from', async () => {
      expect(await provider.compare(PASSWORD, storedHash)).toBe(true)
    })

    it('verifies a scrypt hash with scrypt and never with bcrypt', async () => {
      await provider.compare(PASSWORD, storedHash)

      expect(scryptCalls).toHaveBeenCalledTimes(1)
      const [password, salt, options] = scryptCalls.mock.calls[0] ?? []
      expect(password).toBe(PASSWORD)
      expect(Buffer.from(salt instanceof Uint8Array ? salt : []).toString('hex')).toBe(
        parse(storedHash).salt,
      )
      expect(options).toEqual(PROFILE)
      expect(bcryptCalls).not.toHaveBeenCalled()
    })

    it.each([
      ['a different password', 'incorrect horse battery staple'],
      ['a different letter case', PASSWORD.toUpperCase()],
      ['a trailing space', `${PASSWORD} `],
      ['a leading space', ` ${PASSWORD}`],
      ['a missing last character', PASSWORD.slice(0, -1)],
      ['an empty password', ''],
      ['the stored hash itself', 'stored-hash'],
    ])('rejects %s', async (_label, attempt) => {
      const password = attempt === 'stored-hash' ? storedHash : attempt

      expect(await provider.compare(password, storedHash)).toBe(false)
    })

    it('accepts a hash whose key was derived by node:crypto scrypt', async () => {
      const salt = '000102030405060708090a0b0c0d0e0f'
      const hash = `${PREFIX}${salt}$${nodeScrypt(PASSWORD, salt)}`

      expect(await provider.compare(PASSWORD, hash)).toBe(true)
      expect(await provider.compare(`${PASSWORD}!`, hash)).toBe(false)
    })

    it.each([
      ['an empty password', ''],
      ['a single space', ' '],
      ['a password with non-ASCII characters', UNICODE_PASSWORD],
      ['a password with control characters', 'tab\tnewline\nnull\0end'],
      ['a 73-byte password', 'a'.repeat(73)],
      ['a 4096-character password', 'long-password-'.repeat(293).slice(0, 4096)],
    ])('round-trips %s and rejects a password one character longer', async (_label, password) => {
      const hash = await provider.hash(password)

      expect(hash).toMatch(SCRYPT_HASH)
      expect(await provider.compare(password, hash)).toBe(true)
      expect(await provider.compare(`${password}x`, hash)).toBe(false)
    })

    it('tells apart long passwords that differ only after the 72nd byte', async () => {
      const hash = await provider.hash(`${'a'.repeat(72)}b`)

      expect(await provider.compare(`${'a'.repeat(72)}c`, hash)).toBe(false)
      expect(await provider.compare('a'.repeat(72), hash)).toBe(false)
    })

    it('rejects a stored hash whose key or salt was altered', async () => {
      const { salt, key } = parse(storedHash)

      expect(await provider.compare(PASSWORD, `${PREFIX}${salt}$${changeFirstDigit(key)}`)).toBe(
        false,
      )
      expect(await provider.compare(PASSWORD, `${PREFIX}${changeFirstDigit(salt)}$${key}`)).toBe(
        false,
      )
      expect(
        await provider.compare(
          PASSWORD,
          `${PREFIX}${salt}$${key.slice(0, -1)}${key.endsWith('0') ? '1' : '0'}`,
        ),
      ).toBe(false)
    })

    it('resolves concurrent comparisons independently', async () => {
      const results = await Promise.all([
        provider.compare(PASSWORD, storedHash),
        provider.compare('wrong', storedHash),
        provider.compare(PASSWORD, storedHash),
      ])

      expect(results).toEqual([true, false, true])
    })
  })

  describe('malformed hashes', () => {
    it.each([
      ['an empty string', () => ''],
      ['the plain-text password', () => PASSWORD],
      ['a hexadecimal SHA-256 digest', () => 'a'.repeat(64)],
      [
        'an argon2id hash',
        () => '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG',
      ],
      ['a scrypt hash without its key', (h: string) => h.slice(0, PREFIX.length + 32)],
      ['a key one digit short', (h: string) => h.slice(0, -1)],
      ['a key one byte long', (h: string) => `${h}00`],
      [
        'a salt one byte short',
        (h: string) => `${PREFIX}${parse(h).salt.slice(2)}$${parse(h).key}`,
      ],
      ['a salt one byte long', (h: string) => `${PREFIX}${parse(h).salt}00$${parse(h).key}`],
      ['an empty salt and key', () => `${PREFIX}$`],
      ['uppercase hexadecimal', (h: string) => `${PREFIX}${h.slice(PREFIX.length).toUpperCase()}`],
      ['non-hexadecimal digits', (h: string) => `${h.slice(0, -2)}zz`],
      ['a lower N', (h: string) => h.replace('$32768$', '$16384$')],
      ['a higher N', (h: string) => h.replace('$32768$', '$1048576$')],
      ['a different r', (h: string) => h.replace('$32768$8$3$', '$32768$16$3$')],
      ['a different p', (h: string) => h.replace('$32768$8$3$', '$32768$8$1$')],
      ['a different scheme name', (h: string) => h.replace('$scrypt$', '$SCRYPT$')],
      ['no leading delimiter', (h: string) => h.slice(1)],
      ['leading whitespace', (h: string) => ` ${h}`],
      ['a trailing newline', (h: string) => `${h}\n`],
      ['an extra segment', (h: string) => `${h}$00`],
      ['two hashes joined together', (h: string) => `${h}${h}`],
    ])('returns false for %s without running a key derivation', async (_label, corrupt) => {
      await expect(provider.compare(PASSWORD, corrupt(storedHash))).resolves.toBe(false)

      expect(scryptCalls).not.toHaveBeenCalled()
      expect(bcryptCalls).not.toHaveBeenCalled()
    })
  })

  describe('bcrypt hashes from existing accounts', () => {
    it.each(BCRYPT_2A_VECTORS)(
      'accepts "%s" against its published $2a$ hash',
      async (password, hash) => {
        expect(await provider.compare(password, hash)).toBe(true)
        expect(await provider.compare(`${password}x`, hash)).toBe(false)
      },
    )

    it.each([
      ['cost 12', BCRYPT_COST_12],
      ['cost 10', BCRYPT_COST_10],
    ])('accepts a stored $2b$ hash at %s', async (_label, hash) => {
      expect(await provider.compare(PASSWORD, hash)).toBe(true)
      expect(await provider.compare('incorrect horse battery staple', hash)).toBe(false)
      expect(await provider.compare('', hash)).toBe(false)
    })

    it.each(['$2a$', '$2b$', '$2y$'])(
      'accepts a bcryptjs hash with the %s prefix',
      async (prefix) => {
        const hash = bcryptHashSync(PASSWORD, 4).replace('$2b$', prefix)

        expect(hash.startsWith(`${prefix}04$`)).toBe(true)
        expect(await provider.compare(PASSWORD, hash)).toBe(true)
        expect(await provider.compare(PASSWORD.toUpperCase(), hash)).toBe(false)
      },
    )

    it.each([
      ['an empty password', ''],
      ['a password with non-ASCII characters', UNICODE_PASSWORD],
    ])('accepts a bcrypt hash of %s', async (_label, password) => {
      const hash = bcryptHashSync(password, 4)

      expect(await provider.compare(password, hash)).toBe(true)
      expect(await provider.compare(`${password}x`, hash)).toBe(false)
    })

    it('verifies a bcrypt hash with bcryptjs and never with scrypt', async () => {
      const hash = bcryptHashSync(PASSWORD, 4)

      await provider.compare(PASSWORD, hash)

      expect(bcryptCalls).toHaveBeenCalledTimes(1)
      expect(bcryptCalls).toHaveBeenCalledWith(PASSWORD, hash)
      expect(scryptCalls).not.toHaveBeenCalled()
    })

    it('rejects a bcrypt hash whose digest was altered', async () => {
      const hash = bcryptHashSync(PASSWORD, 4)
      const altered = hash.slice(0, -1) + (hash.endsWith('a') ? 'b' : 'a')

      expect(await provider.compare(PASSWORD, altered)).toBe(false)
    })

    it.each([
      ['a cost above 16', (h: string) => h.replace('$04$', '$17$')],
      ['the maximum bcrypt cost', (h: string) => h.replace('$04$', '$31$')],
      ['a cost below 4', (h: string) => h.replace('$04$', '$03$')],
      ['a zero cost', (h: string) => h.replace('$04$', '$00$')],
      ['a one-digit cost', (h: string) => h.replace('$04$', '$4$')],
      ['a three-digit cost', (h: string) => h.replace('$04$', '$004$')],
      ['no cost', (h: string) => h.replace('$04$', '$$')],
      ['an unknown $2x$ revision', (h: string) => h.replace('$2b$', '$2x$')],
      ['the original $2$ revision', (h: string) => h.replace('$2b$', '$2$')],
      ['a $3b$ scheme', (h: string) => h.replace('$2b$', '$3b$')],
      ['a body one character short', (h: string) => h.slice(0, -1)],
      ['a body one character long', (h: string) => `${h}a`],
      ['a character outside the bcrypt alphabet', (h: string) => `${h.slice(0, -1)}!`],
      ['leading whitespace', (h: string) => ` ${h}`],
      ['a trailing newline', (h: string) => `${h}\n`],
      ['no leading delimiter', (h: string) => h.slice(1)],
    ])(
      'returns false for a bcrypt hash with %s without running bcrypt',
      async (_label, corrupt) => {
        const hash = bcryptHashSync(PASSWORD, 4)

        expect(await provider.compare(PASSWORD, hash)).toBe(true)
        bcryptCalls.mockClear()

        await expect(provider.compare(PASSWORD, corrupt(hash))).resolves.toBe(false)
        expect(bcryptCalls).not.toHaveBeenCalled()
        expect(scryptCalls).not.toHaveBeenCalled()
      },
    )

    it('moves an existing account from bcrypt to scrypt on its next sign-in', async () => {
      expect(await provider.compare(PASSWORD, BCRYPT_COST_10)).toBe(true)

      const upgraded = await provider.hash(PASSWORD)

      expect(upgraded).toMatch(SCRYPT_HASH)
      expect(await provider.compare(PASSWORD, upgraded)).toBe(true)
      expect(await provider.compare('incorrect horse battery staple', upgraded)).toBe(false)
    })
  })
})
