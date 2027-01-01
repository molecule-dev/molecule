/**
 * Regression test: `@molecule/api-phone-verification-sms` documents and enforces
 * real password reauthentication (`checkPassword`), unique phone ownership lookup,
 * database persistence, stable `hashSecret`, and migration SQL, with no
 * placeholder checks.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { isPhoneVerificationError } from '@molecule/api-phone-verification'
import type { SMSProvider } from '@molecule/api-sms'

import { createMemoryPhoneVerificationStore, createProvider } from '../index.js'

const PACKAGE = join(__dirname, '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

function createSpySms(): {
  sms: SMSProvider
  sent: Array<{ to: string; message: string }>
  lastCode: () => string
} {
  const sent: Array<{ to: string; message: string }> = []
  const sms: SMSProvider = {
    send: vi.fn(async (to, message) => {
      sent.push({ to, message })
      return { id: `sms-${sent.length}`, status: 'sent', to }
    }),
    sendBulk: vi.fn(async () => ({ results: [], total: 0, successful: 0, failed: 0 })),
    getStatus: vi.fn(async (id) => ({ id, status: 'delivered' })),
  }
  const lastCode = (): string => {
    const match = /\b(\d{6})\b/.exec(sent.at(-1)?.message ?? '')
    if (!match) throw new Error('Expected 6-digit verification code in SMS')
    return match[1]
  }
  return { sms, sent, lastCode }
}

describe('@molecule/api-phone-verification-sms security and wiring docs', () => {
  it('replaces placeholder checks with real password reauth, uniqueness, hashSecret, and migration setup', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('checkPassword')
    expect(doc).toContain('@molecule/api-resource-user')
    expect(doc).toContain('phone_verification_records')
    expect(doc).toContain('PHONE_VERIFICATION_SECRET')
    expect(doc).toContain('PHONE_VERIFICATION_MIGRATION_SQL')
    expect(doc).toContain('getPhoneVerificationMigrationSql')
    expect(doc).not.toContain('Boolean(currentPassword)')
    expect(doc).not.toContain('return false')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates real wiring and guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('checkPassword')
    expect(readme).toContain('PHONE_VERIFICATION_MIGRATION_SQL')
    expect(readme).not.toContain('Boolean(currentPassword)')
  })

  it('executes documented verifyReauth wiring with correct, incorrect, empty, and unavailable credentials', async () => {
    const { sms, sent, lastCode } = createSpySms()
    let nowMs = Date.parse('2026-12-18T10:00:00Z')
    const store = createMemoryPhoneVerificationStore()
    // Simulated credential table mirroring checkPassword(subjectId, password):
    // password user has a stored password; oauth-only user has null; unavailable user fails lookup.
    const passwords = new Map<string, string | null>([
      ['user-pw', 's3cr3t-pass'],
      ['user-oauth', null],
    ])
    let credentialStoreDown = false
    const checkPassword = vi.fn(async (subjectId: string, password: string): Promise<boolean> => {
      if (typeof password !== 'string' || password === '') return false
      if (credentialStoreDown) return false
      const stored = passwords.get(subjectId) ?? null
      return stored !== null && stored === password
    })

    const provider = createProvider({
      sms,
      store,
      hashSecret: 'stable-phone-verification-secret',
      resendCooldownSeconds: 0,
      changeCooldownHours: 24,
      verifyReauth: ({ subjectId, currentPassword }) =>
        checkPassword(subjectId, currentPassword ?? ''),
      now: () => new Date(nowMs),
    })

    // Seed verified phones for both users (initial verification does not require reauth).
    await provider.requestCode({ subjectId: 'user-pw', phone: '+14155550100' })
    await provider.confirmCode({ subjectId: 'user-pw', code: lastCode() })
    await provider.requestCode({ subjectId: 'user-oauth', phone: '+14155550200' })
    await provider.confirmCode({ subjectId: 'user-oauth', code: lastCode() })
    sent.length = 0

    // Advance past 24h replacement cooldown.
    nowMs += 25 * 3600 * 1000

    // 1. Empty / omitted credentials -> 403 reauth_required, zero SMS sent.
    for (const currentPassword of [undefined, '']) {
      await expect(
        provider.requestCode({ subjectId: 'user-pw', phone: '+14155550101', currentPassword }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          isPhoneVerificationError(err) && err.code === 'reauth_required' && err.httpStatus === 403,
      )
    }
    expect(sent).toHaveLength(0)

    // 2. Incorrect password -> 403 reauth_required, zero SMS sent.
    await expect(
      provider.requestCode({
        subjectId: 'user-pw',
        phone: '+14155550101',
        currentPassword: 'wrong-password',
      }),
    ).rejects.toMatchObject({ code: 'reauth_required', httpStatus: 403 })
    expect(sent).toHaveLength(0)

    // 3. Unavailable credentials (OAuth-only account with no password hash, and DB lookup failure) -> 403.
    await expect(
      provider.requestCode({
        subjectId: 'user-oauth',
        phone: '+14155550201',
        currentPassword: 'any-password',
      }),
    ).rejects.toMatchObject({ code: 'reauth_required', httpStatus: 403 })

    credentialStoreDown = true
    await expect(
      provider.requestCode({
        subjectId: 'user-pw',
        phone: '+14155550101',
        currentPassword: 's3cr3t-pass',
      }),
    ).rejects.toMatchObject({ code: 'reauth_required', httpStatus: 403 })
    credentialStoreDown = false
    expect(sent).toHaveLength(0)

    // 4. Correct credentials -> replacement succeeds and confirms across a restarted provider sharing hashSecret.
    const replaced = await provider.requestCode({
      subjectId: 'user-pw',
      phone: '+14155550101',
      currentPassword: 's3cr3t-pass',
    })
    expect(replaced.phone).toBe('+14155550101')
    expect(sent).toHaveLength(1)
    const code = lastCode()

    const wrongSecretInstance = createProvider({
      sms,
      store,
      hashSecret: 'different-secret',
      now: () => new Date(nowMs),
    })
    await expect(
      wrongSecretInstance.confirmCode({ subjectId: 'user-pw', code }),
    ).rejects.toMatchObject({ code: 'invalid_code' })

    const restartedInstance = createProvider({
      sms,
      store,
      hashSecret: 'stable-phone-verification-secret',
      now: () => new Date(nowMs),
    })
    const confirmed = await restartedInstance.confirmCode({ subjectId: 'user-pw', code })
    expect(confirmed.verified).toBe(true)
    expect(confirmed.phone).toBe('+14155550101')
  })
})
