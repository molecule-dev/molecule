import { afterEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import {
  type DatabasePool,
  type DatabaseTransaction,
  setPool,
  withTransaction,
} from '@molecule/api-database'
import { isPhoneVerificationError } from '@molecule/api-phone-verification'
import { setProvider as setSmsProvider, type SMSProvider } from '@molecule/api-sms'

import {
  createDatabasePhoneVerificationStore,
  createMemoryPhoneVerificationStore,
  createProvider,
  getPhoneVerificationMigrationSql,
  normalizeE164Phone,
  PHONE_VERIFICATION_MIGRATION_SQL,
  type StoredPhoneVerificationRecord,
} from '../index.js'

function createSpySms(override?: Partial<SMSProvider>): {
  sms: SMSProvider
  sent: Array<{ to: string; message: string; from?: string }>
  lastCode: () => string
} {
  const sent: Array<{ to: string; message: string; from?: string }> = []
  const sms: SMSProvider = {
    send: vi.fn<SMSProvider['send']>(async (to, message, options) => {
      sent.push({ to, message, from: options?.from })
      return { id: `sms-${sent.length}`, status: 'sent', to }
    }),
    sendBulk: vi.fn<SMSProvider['sendBulk']>(async () => ({
      results: [],
      total: 0,
      successful: 0,
      failed: 0,
    })),
    getStatus: vi.fn<SMSProvider['getStatus']>(async (id) => ({ id, status: 'delivered' })),
    ...override,
  }
  const lastCode = (): string => {
    const last = sent.at(-1)?.message ?? ''
    const match = /\b(\d{6})\b/.exec(last)
    if (!match) throw new Error(`No 6-digit code in SMS: ${last}`)
    return match[1]
  }
  return { sms, sent, lastCode }
}

describe('@molecule/api-phone-verification-sms', () => {
  afterEach(() => {
    unbond('database')
    unbond('sms')
    unbond('logger')
    unbond('analytics')
    vi.restoreAllMocks()
  })
  it('normalizes valid E.164 numbers and rejects invalid ones', () => {
    expect(normalizeE164Phone('+1 (415) 555-2671')).toBe('+14155552671')
    expect(normalizeE164Phone('0044 7911 123456')).toBe('+447911123456')
    expect(normalizeE164Phone('415-555-2671', { defaultCountryCode: '+1' })).toBe('+14155552671')
    expect(
      normalizeE164Phone('07911 123456', { defaultCountryCode: '+44', stripLeadingZero: true }),
    ).toBe('+447911123456')

    for (const bad of [
      '',
      '4155552671',
      '+01234567',
      '+123',
      '+1234567890123456',
      '+1415abc2671',
    ]) {
      try {
        normalizeE164Phone(bad)
        throw new Error(`Expected "${bad}" to throw`)
      } catch (error) {
        expect(isPhoneVerificationError(error)).toBe(true)
        if (isPhoneVerificationError(error)) {
          expect(error.code).toBe('invalid_phone')
          expect(error.httpStatus).toBe(400)
        }
      }
    }
  })

  it('completes request -> confirm -> status lifecycle and calls onVerified', async () => {
    const { sms, sent, lastCode } = createSpySms()
    const onVerified = vi.fn()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const provider = createProvider({
      sms,
      hashSecret: 'test-pepper',
      onVerified,
      now: () => new Date(nowMs),
    })

    const requested = await provider.requestCode({
      subjectId: 'user-1',
      phone: '+1 (415) 555-2671',
    })
    expect(requested.phone).toBe('+14155552671')
    expect(requested.maskedPhone).toBe('+14•••••2671')
    expect(requested.expiresInSeconds).toBe(600)
    expect(requested.deliveryId).toBe('sms-1')
    expect(sent).toHaveLength(1)

    const pendingStatus = await provider.getStatus('user-1')
    expect(pendingStatus.verified).toBe(false)
    expect(pendingStatus.pendingPhone).toBe('+14155552671')

    const code = lastCode()
    // Grouping spaces and dashes are stripped automatically
    const confirmed = await provider.confirmCode({
      subjectId: 'user-1',
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      phone: '+14155552671',
    })
    expect(confirmed.verified).toBe(true)
    expect(confirmed.phone).toBe('+14155552671')
    expect(onVerified).toHaveBeenCalledWith({
      subjectId: 'user-1',
      phone: '+14155552671',
      verifiedAt: new Date(nowMs),
    })

    const finalStatus = await provider.getStatus('user-1')
    expect(finalStatus.verified).toBe(true)
    expect(finalStatus.phone).toBe('+14155552671')
    expect(finalStatus.pendingPhone).toBeUndefined()
    expect(finalStatus.cooldownEndsAt).toEqual(new Date(nowMs + 24 * 3600 * 1000))

    // Replaying the same code fails cleanly
    nowMs += 1000
    await expect(provider.confirmCode({ subjectId: 'user-1', code })).rejects.toMatchObject({
      code: 'code_not_found',
      httpStatus: 400,
    })
  })

  it('tracks failed attempts and invalidates challenge after maxAttempts', async () => {
    const { sms, lastCode } = createSpySms()
    const provider = createProvider({ sms, maxAttempts: 3, hashSecret: 'pepper' })

    await provider.requestCode({ subjectId: 'user-2', phone: '+14155550002' })
    const realCode = lastCode()
    const wrongCode = realCode === '000000' ? '111111' : '000000'

    await expect(
      provider.confirmCode({ subjectId: 'user-2', code: wrongCode }),
    ).rejects.toMatchObject({ code: 'invalid_code', remainingAttempts: 2 })

    await expect(
      provider.confirmCode({ subjectId: 'user-2', code: wrongCode }),
    ).rejects.toMatchObject({ code: 'invalid_code', remainingAttempts: 1 })

    await expect(
      provider.confirmCode({ subjectId: 'user-2', code: wrongCode }),
    ).rejects.toMatchObject({ code: 'too_many_attempts', httpStatus: 429, remainingAttempts: 0 })

    // Even the real code is now rejected because the challenge was invalidated
    await expect(
      provider.confirmCode({ subjectId: 'user-2', code: realCode }),
    ).rejects.toMatchObject({ code: 'code_not_found' })
  })

  it('rejects expired challenges and supports revokePending', async () => {
    const { sms, lastCode } = createSpySms()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const provider = createProvider({
      sms,
      codeTtlSeconds: 60,
      resendCooldownSeconds: 0,
      now: () => new Date(nowMs),
    })

    await provider.requestCode({ subjectId: 'user-3', phone: '+14155550003' })
    const code = lastCode()
    nowMs += 61_000
    await expect(provider.confirmCode({ subjectId: 'user-3', code })).rejects.toMatchObject({
      code: 'code_expired',
      httpStatus: 400,
    })

    await provider.requestCode({ subjectId: 'user-3', phone: '+14155550003' })
    await provider.revokePending('user-3')
    await expect(
      provider.confirmCode({ subjectId: 'user-3', code: lastCode() }),
    ).rejects.toMatchObject({ code: 'code_not_found' })
  })

  it('enforces resend cooldown, per-subject, per-phone, and global rate limits', async () => {
    const { sms } = createSpySms()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const provider = createProvider({
      sms,
      resendCooldownSeconds: 30,
      perSubjectLimit: { max: 2, windowSeconds: 3600 },
      perPhoneLimit: { max: 2, windowSeconds: 3600 },
      globalLimit: { max: 3, windowSeconds: 3600 },
      now: () => new Date(nowMs),
    })

    await provider.requestCode({ subjectId: 'u1', phone: '+14155551111' })
    // Resend cooldown active
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155551111' }),
    ).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 })

    nowMs += 31_000
    await provider.requestCode({ subjectId: 'u1', phone: '+14155551111' })

    // Per-subject limit (2/hr) hit
    nowMs += 31_000
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155552222' }),
    ).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 })

    // Per-phone limit (2/hr) hit by a different subject targeting the same phone
    await expect(
      provider.requestCode({ subjectId: 'u2', phone: '+14155551111' }),
    ).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 })

    // Third global send succeeds on a fresh phone, fourth hits global limit (3/hr)
    await provider.requestCode({ subjectId: 'u2', phone: '+14155552222' })
    await expect(
      provider.requestCode({ subjectId: 'u3', phone: '+14155553333' }),
    ).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 })
  })

  it('enforces change cooldown, reauth hook, and phone-in-use conflict before sending SMS', async () => {
    const { sms, sent, lastCode } = createSpySms()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const verifyReauth = vi.fn(({ currentPassword }) => currentPassword === 'correct-pw')
    const checkPhoneInUse = vi.fn((phone: string) => phone === '+14155559999')

    const provider = createProvider({
      sms,
      resendCooldownSeconds: 0,
      changeCooldownHours: 24,
      verifyReauth,
      checkPhoneInUse,
      now: () => new Date(nowMs),
    })

    // Phone already used by another user -> 409 before sending SMS
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155559999' }),
    ).rejects.toMatchObject({ code: 'phone_in_use', httpStatus: 409 })
    expect(sent).toHaveLength(0)

    // Initial verification does not invoke verifyReauth
    await provider.requestCode({ subjectId: 'u1', phone: '+14155550010' })
    expect(verifyReauth).not.toHaveBeenCalled()
    await provider.confirmCode({ subjectId: 'u1', code: lastCode() })

    // Replacing within 24h -> change_cooldown
    nowMs += 3600 * 1000
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155550011' }),
    ).rejects.toMatchObject({ code: 'change_cooldown', httpStatus: 429 })

    // After 24h, replacing requires re-auth
    nowMs += 24 * 3600 * 1000
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155550011' }),
    ).rejects.toMatchObject({ code: 'reauth_required', httpStatus: 403 })

    // With valid re-auth, replacement succeeds
    const res = await provider.requestCode({
      subjectId: 'u1',
      phone: '+14155550011',
      currentPassword: 'correct-pw',
    })
    expect(res.phone).toBe('+14155550011')
  })

  it('cleans up unsent challenge and emits delivery_failed when SMS transport throws', async () => {
    unbond('analytics')
    const { sms } = createSpySms({
      send: vi.fn(async () => {
        throw new Error('Twilio 503')
      }),
    })
    const store = createMemoryPhoneVerificationStore()
    const provider = createProvider({ sms, store })

    await expect(
      provider.requestCode({ subjectId: 'u-fail', phone: '+14155550099' }),
    ).rejects.toMatchObject({ code: 'delivery_failed', httpStatus: 502 })

    expect(await store.getChallenge('u-fail')).toBeNull()
  })

  it('generates valid migration SQL and executes parameterized queries via database store', async () => {
    expect(PHONE_VERIFICATION_MIGRATION_SQL).toContain('phone_verification_challenges')
    expect(getPhoneVerificationMigrationSql('custom_pv')).toContain('custom_pv_records')
    expect(() => getPhoneVerificationMigrationSql('bad-prefix; DROP TABLE')).toThrow()

    const queries: Array<{ text: string; values?: unknown[] }> = []
    const fakePool: DatabasePool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (text.includes('SELECT COUNT(*)')) return { rows: [{ count: '0' }], rowCount: 1 }
        if (text.includes('RETURNING attempts')) return { rows: [{ attempts: 1 }], rowCount: 1 }
        if (text.includes('RETURNING id')) return { rows: [{ id: 'c1' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }) as DatabasePool['query'],
      connect: vi.fn(),
      end: vi.fn(),
    }

    const dbStore = createDatabasePhoneVerificationStore({ pool: fakePool })

    await dbStore.saveChallenge({
      id: 'c1',
      subjectId: 'u1',
      phone: '+14155552671',
      codeSalt: 'salt',
      codeHash: 'hash',
      attempts: 0,
      maxAttempts: 5,
      expiresAt: new Date(),
      createdAt: new Date(),
    })
    expect(queries[0]?.text).toContain('DELETE FROM phone_verification_challenges')
    expect(queries[1]?.text).toContain('INSERT INTO phone_verification_challenges')

    const inc = await dbStore.incrementAttempts('c1', 5)
    expect(inc).toEqual({ attempts: 1, exhausted: false })
    const incQuery = queries.find((q) => q.text.includes('UPDATE phone_verification_challenges'))
    expect(incQuery?.text).toContain('WHERE id = $1 AND attempts < $2')
    expect(incQuery?.values).toEqual(['c1', 5])

    const eventId = await dbStore.recordSendEvent({
      subjectId: 'u1',
      phone: '+14155552671',
      sentAt: new Date(),
    })
    expect(typeof eventId).toBe('string')
    expect(eventId).toBeTruthy()
    const insertEventQuery = queries.find((q) =>
      q.text.includes('INSERT INTO phone_verification_events'),
    )
    expect(insertEventQuery?.values?.[0]).toBe(eventId)

    await dbStore.deleteSendEvent?.(eventId as string)
    const deleteEventQuery = queries.find((q) =>
      q.text.includes('DELETE FROM phone_verification_events WHERE id = $1'),
    )
    expect(deleteEventQuery?.values).toEqual([eventId])

    const consumed = await dbStore.consumeChallenge('c1', new Date())
    expect(consumed).toBe(true)
  })

  it('handles atomic SQL incrementAttempts exhaustion and 0-row already-exhausted cleanup', async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = []
    let nextAttemptsRows: Array<{ attempts: number }> = []
    const fakePool: DatabasePool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (text.includes('RETURNING attempts')) {
          return { rows: nextAttemptsRows, rowCount: nextAttemptsRows.length }
        }
        return { rows: [], rowCount: 0 }
      }) as DatabasePool['query'],
      connect: vi.fn(),
      end: vi.fn(),
    }

    const dbStore = createDatabasePhoneVerificationStore({ pool: fakePool })

    // 0 rows returned (already exhausted or concurrently deleted) -> best-effort DELETE + exhausted
    nextAttemptsRows = []
    const zeroRowRes = await dbStore.incrementAttempts('c-gone', 5)
    expect(zeroRowRes).toEqual({ attempts: 5, exhausted: true })
    expect(queries[0]?.text).toContain('WHERE id = $1 AND attempts < $2')
    expect(queries[0]?.values).toEqual(['c-gone', 5])
    expect(queries[1]?.text).toContain('DELETE FROM phone_verification_challenges WHERE id = $1')
    expect(queries[1]?.values).toEqual(['c-gone'])

    // Reaching maxAttempts -> DELETE + exhausted
    queries.length = 0
    nextAttemptsRows = [{ attempts: 5 }]
    const maxRes = await dbStore.incrementAttempts('c-max', 5)
    expect(maxRes).toEqual({ attempts: 5, exhausted: true })
    expect(queries[0]?.text).toContain('WHERE id = $1 AND attempts < $2')
    expect(queries[1]?.text).toContain('DELETE FROM phone_verification_challenges WHERE id = $1')
    expect(queries[1]?.values).toEqual(['c-max'])
  })

  it('guards memory store incrementAttempts against already-exhausted challenges', async () => {
    const store = createMemoryPhoneVerificationStore()
    await store.saveChallenge({
      id: 'c-exhausted',
      subjectId: 'u-ex',
      phone: '+14155550055',
      codeSalt: 'salt',
      codeHash: 'hash',
      attempts: 5,
      maxAttempts: 5,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    })

    const res = await store.incrementAttempts('c-exhausted', 5)
    expect(res).toEqual({ attempts: 5, exhausted: true })
    expect(await store.getChallenge('u-ex')).toBeNull()
  })

  it('enforces perSubjectLimit under concurrent requestCode bursts with async-delayed SMS', async () => {
    const sent: Array<{ to: string; message: string }> = []
    const { sms } = createSpySms({
      send: vi.fn<SMSProvider['send']>(async (to, message) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        sent.push({ to, message })
        return { id: `sms-${sent.length}`, status: 'sent', to }
      }),
    })

    const provider = createProvider({
      sms,
      resendCooldownSeconds: 0,
      perSubjectLimit: { max: 3, windowSeconds: 3600 },
      perPhoneLimit: false,
      globalLimit: false,
    })

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        provider.requestCode({
          subjectId: 'burst-subject',
          phone: `+1415555010${i}`,
        }),
      ),
    )

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]

    expect(fulfilled).toHaveLength(3)
    expect(rejected).toHaveLength(2)
    for (const item of rejected) {
      expect(isPhoneVerificationError(item.reason)).toBe(true)
      if (isPhoneVerificationError(item.reason)) {
        expect(item.reason.code).toBe('rate_limited')
        expect(item.reason.httpStatus).toBe(429)
      }
    }
    expect(sms.send).toHaveBeenCalledTimes(3)
    expect(sent).toHaveLength(3)
  })

  it('enforces perPhoneLimit under concurrent requestCode bursts across distinct subjects', async () => {
    const { sms } = createSpySms({
      send: vi.fn<SMSProvider['send']>(async (to) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { id: `sms-${to}`, status: 'sent', to }
      }),
    })

    const provider = createProvider({
      sms,
      resendCooldownSeconds: 0,
      perSubjectLimit: { max: 10, windowSeconds: 3600 },
      perPhoneLimit: { max: 3, windowSeconds: 3600 },
    })

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        provider.requestCode({
          subjectId: `burst-user-${i}`,
          phone: '+14155557777',
        }),
      ),
    )

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]

    expect(fulfilled).toHaveLength(3)
    expect(rejected).toHaveLength(2)
    for (const item of rejected) {
      expect(isPhoneVerificationError(item.reason)).toBe(true)
      if (isPhoneVerificationError(item.reason)) {
        expect(item.reason.code).toBe('rate_limited')
        expect(item.reason.httpStatus).toBe(429)
      }
    }
    expect(sms.send).toHaveBeenCalledTimes(3)
  })

  it('rolls back reserved send event when sms.send fails so quota is not burned', async () => {
    unbond('analytics')
    let callCount = 0
    const { sms } = createSpySms({
      send: vi.fn<SMSProvider['send']>(async (to) => {
        callCount += 1
        if (callCount === 1) {
          throw new Error('Twilio 503')
        }
        if (callCount === 2) {
          return { id: 'sms-failed', status: 'failed', to }
        }
        return { id: 'sms-ok', status: 'sent', to }
      }),
    })

    const nowMs = Date.parse('2026-12-17T12:00:00Z')
    const store = createMemoryPhoneVerificationStore()
    const provider = createProvider({
      sms,
      store,
      resendCooldownSeconds: 30,
      perSubjectLimit: { max: 1, windowSeconds: 3600 },
      perPhoneLimit: { max: 1, windowSeconds: 3600 },
      now: () => new Date(nowMs),
    })

    // First attempt throws -> challenge + send event rolled back
    await expect(
      provider.requestCode({ subjectId: 'u-rollback', phone: '+14155550088' }),
    ).rejects.toMatchObject({ code: 'delivery_failed', httpStatus: 502 })
    expect(await store.getChallenge('u-rollback')).toBeNull()
    expect(
      await store.countSendEvents({ subjectId: 'u-rollback', since: new Date(nowMs - 3600_000) }),
    ).toBe(0)
    expect(await store.getLastSendAt('u-rollback')).toBeNull()

    // Second attempt returns status: 'failed' -> challenge + send event rolled back
    await expect(
      provider.requestCode({ subjectId: 'u-rollback', phone: '+14155550088' }),
    ).rejects.toMatchObject({ code: 'delivery_failed', httpStatus: 502 })
    expect(await store.getChallenge('u-rollback')).toBeNull()
    expect(
      await store.countSendEvents({ subjectId: 'u-rollback', since: new Date(nowMs - 3600_000) }),
    ).toBe(0)

    // Third attempt succeeds immediately without hitting rate_limited or resend cooldown
    const ok = await provider.requestCode({ subjectId: 'u-rollback', phone: '+14155550088' })
    expect(ok.deliveryId).toBe('sms-ok')
    expect(
      await store.countSendEvents({ subjectId: 'u-rollback', since: new Date(nowMs - 3600_000) }),
    ).toBe(1)
  })

  it('serializes concurrent wrong confirmCode guesses and invalidates challenge after maxAttempts', async () => {
    const { sms, lastCode } = createSpySms()
    const baseStore = createMemoryPhoneVerificationStore()
    const incrementSpy = vi.fn(async (challengeId: string, maxAttempts: number) => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return baseStore.incrementAttempts(challengeId, maxAttempts)
    })
    const delayedStore = {
      ...baseStore,
      async getChallenge(subjectId: string) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return baseStore.getChallenge(subjectId)
      },
      incrementAttempts: incrementSpy,
    }

    const provider = createProvider({
      sms,
      store: delayedStore,
      maxAttempts: 5,
      hashSecret: 'pepper',
    })

    await provider.requestCode({ subjectId: 'u-brute', phone: '+14155550077' })
    const realCode = lastCode()
    const wrongCode = realCode === '000000' ? '111111' : '000000'

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        provider.confirmCode({ subjectId: 'u-brute', code: wrongCode }),
      ),
    )

    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    const codes = (results as PromiseRejectedResult[]).map((r) => {
      expect(isPhoneVerificationError(r.reason)).toBe(true)
      return isPhoneVerificationError(r.reason) ? r.reason.code : 'unknown'
    })

    expect(codes.filter((c) => c === 'invalid_code')).toHaveLength(4)
    expect(codes.filter((c) => c === 'too_many_attempts')).toHaveLength(1)
    expect(codes.filter((c) => c === 'code_not_found')).toHaveLength(3)
    expect(incrementSpy).toHaveBeenCalledTimes(5)
    expect(await baseStore.getChallenge('u-brute')).toBeNull()

    // Subsequent attempt with the REAL code is rejected because the challenge was deleted
    await expect(
      provider.confirmCode({ subjectId: 'u-brute', code: realCode }),
    ).rejects.toMatchObject({ code: 'code_not_found', httpStatus: 400 })
  })

  it('prevents double-consumption when concurrent confirmCode calls submit the real code', async () => {
    const { sms, lastCode } = createSpySms()
    const onVerified = vi.fn()
    const baseStore = createMemoryPhoneVerificationStore()
    const delayedStore = {
      ...baseStore,
      async getChallenge(subjectId: string) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return baseStore.getChallenge(subjectId)
      },
      async consumeChallenge(challengeId: string, now: Date) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return baseStore.consumeChallenge(challengeId, now)
      },
    }

    const provider = createProvider({
      sms,
      store: delayedStore,
      onVerified,
      hashSecret: 'pepper',
    })

    await provider.requestCode({ subjectId: 'u-double', phone: '+14155550066' })
    const realCode = lastCode()

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        provider.confirmCode({ subjectId: 'u-double', code: realCode }),
      ),
    )

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(4)
    for (const item of rejected) {
      expect(isPhoneVerificationError(item.reason)).toBe(true)
      if (isPhoneVerificationError(item.reason)) {
        expect(item.reason.code).toBe('code_not_found')
      }
    }
    expect(onVerified).toHaveBeenCalledTimes(1)
  })

  it('enforces multi-window rate limits and attaches limitScope and windowSeconds on refusals', async () => {
    const { sms } = createSpySms()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const provider = createProvider({
      sms,
      resendCooldownSeconds: 30,
      perSubjectLimit: [
        { max: 2, windowSeconds: 3600 },
        { max: 3, windowSeconds: 86_400 },
      ],
      perPhoneLimit: [
        { max: 3, windowSeconds: 3600 },
        { max: 5, windowSeconds: 86_400 },
      ],
      globalLimit: [
        { max: 6, windowSeconds: 3600 },
        { max: 10, windowSeconds: 86_400 },
      ],
      now: () => new Date(nowMs),
    })

    // 1. Resend cooldown attaches limitScope: 'cooldown' and windowSeconds: 30
    await provider.requestCode({ subjectId: 'u1', phone: '+14155551111' })
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155551111' }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'cooldown',
      windowSeconds: 30,
      retryAfterSeconds: 30,
    })

    // 2. Per-subject hourly window (2/hr) vs daily window (3/day)
    nowMs += 31_000
    await provider.requestCode({ subjectId: 'u1', phone: '+14155551112' })
    nowMs += 31_000
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155551113' }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'subject',
      windowSeconds: 3600,
      retryAfterSeconds: 3600,
    })

    // Advance past 1 hour: 3rd send for u1 succeeds, 4th hits the 24-hour subject cap
    nowMs += 3601_000
    await provider.requestCode({ subjectId: 'u1', phone: '+14155551113' })
    nowMs += 31_000
    await expect(
      provider.requestCode({ subjectId: 'u1', phone: '+14155551114' }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'subject',
      windowSeconds: 86_400,
      retryAfterSeconds: 86_400,
    })

    // 3. Per-phone hourly (3/hr) and daily (5/day) across distinct subjects
    const targetPhone = '+14155558888'
    await provider.requestCode({ subjectId: 'p1', phone: targetPhone })
    await provider.requestCode({ subjectId: 'p2', phone: targetPhone })
    await provider.requestCode({ subjectId: 'p3', phone: targetPhone })
    await expect(
      provider.requestCode({ subjectId: 'p4', phone: targetPhone }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'phone',
      windowSeconds: 3600,
      retryAfterSeconds: 3600,
    })

    // Advance 2 hours: hourly window clears, 2 more sends succeed (total 5 in 24h), 6th hits 86400s cap
    nowMs += 2 * 3600_000
    await provider.requestCode({ subjectId: 'p4', phone: targetPhone })
    await provider.requestCode({ subjectId: 'p5', phone: targetPhone })
    await expect(
      provider.requestCode({ subjectId: 'p6', phone: targetPhone }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'phone',
      windowSeconds: 86_400,
      retryAfterSeconds: 86_400,
    })

    // 4. Global daily cap (10/day): 8 sent so far, 2 more succeed, 11th hits global 86400s cap
    await provider.requestCode({ subjectId: 'g1', phone: '+14155552001' })
    await provider.requestCode({ subjectId: 'g2', phone: '+14155552002' })
    await expect(
      provider.requestCode({ subjectId: 'g3', phone: '+14155552003' }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      limitScope: 'global',
      windowSeconds: 86_400,
      retryAfterSeconds: 86_400,
    })
  })

  it('acquires sorted PostgreSQL advisory locks in a DB transaction and commits BEFORE sms.send', async () => {
    const timeline: string[] = []
    const lockKeysExecuted: string[] = []

    interface InMemRow {
      [key: string]: unknown
      id: string
      subject_id: string
      phone: string
      code_salt: string
      code_hash: string
      attempts: number
      max_attempts: number
      expires_at: Date
      created_at: Date
    }
    const challenges = new Map<string, InMemRow>()
    const events: Array<{ id: string; subject_id: string; phone: string; sent_at: Date }> = []
    const records = new Map<string, { subject_id: string; phone: string; verified_at: Date }>()

    const executeSql = async (
      text: string,
      values: unknown[] = [],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
      if (text.includes('pg_advisory_xact_lock')) {
        const key = String(values[0])
        lockKeysExecuted.push(key)
        timeline.push(`lock:${key}`)
        return { rows: [], rowCount: 0 }
      }
      if (text.startsWith('SAVEPOINT') || text.startsWith('RELEASE SAVEPOINT')) {
        timeline.push(text)
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT subject_id, phone, verified_at FROM phone_verification_records')) {
        const row = records.get(String(values[0]))
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (text.includes('INSERT INTO phone_verification_records')) {
        records.set(String(values[0]), {
          subject_id: String(values[0]),
          phone: String(values[1]),
          verified_at: values[2] as Date,
        })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SELECT sent_at FROM phone_verification_events')) {
        const matching = events
          .filter((e) => e.subject_id === String(values[0]))
          .sort((a, b) => b.sent_at.getTime() - a.sent_at.getTime())
        return {
          rows: matching[0] ? [{ sent_at: matching[0].sent_at }] : [],
          rowCount: matching[0] ? 1 : 0,
        }
      }
      if (text.includes('SELECT COUNT(*) AS count FROM phone_verification_events')) {
        const since = (values[0] as Date).getTime()
        const filtered = events.filter((e) => {
          if (e.sent_at.getTime() < since) return false
          if (text.includes('subject_id = $2') && e.subject_id !== String(values[1])) return false
          if (text.includes('phone = $2') && e.phone !== String(values[1])) return false
          return true
        })
        return { rows: [{ count: String(filtered.length) }], rowCount: 1 }
      }
      if (text.includes('DELETE FROM phone_verification_challenges WHERE subject_id = $1')) {
        challenges.delete(String(values[0]))
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO phone_verification_challenges')) {
        challenges.set(String(values[1]), {
          id: String(values[0]),
          subject_id: String(values[1]),
          phone: String(values[2]),
          code_salt: String(values[3]),
          code_hash: String(values[4]),
          attempts: Number(values[5]),
          max_attempts: Number(values[6]),
          expires_at: values[7] as Date,
          created_at: values[8] as Date,
        })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO phone_verification_events')) {
        events.push({
          id: String(values[0]),
          subject_id: String(values[1]),
          phone: String(values[2]),
          sent_at: values[3] as Date,
        })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('DELETE FROM phone_verification_events WHERE id = $1')) {
        const idx = events.findIndex((e) => e.id === String(values[0]))
        if (idx !== -1) events.splice(idx, 1)
        return { rows: [], rowCount: idx !== -1 ? 1 : 0 }
      }
      if (text.includes('SELECT id, subject_id, phone, code_salt, code_hash')) {
        const row = challenges.get(String(values[0]))
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (text.includes('UPDATE phone_verification_challenges')) {
        const id = String(values[0])
        const max = Number(values[1])
        const found = [...challenges.values()].find((c) => c.id === id)
        if (!found || found.attempts >= max) {
          return { rows: [], rowCount: 0 }
        }
        found.attempts += 1
        return { rows: [{ attempts: found.attempts }], rowCount: 1 }
      }
      if (
        text.includes('DELETE FROM phone_verification_challenges') &&
        text.includes('RETURNING id')
      ) {
        const id = String(values[0])
        const now = values[1] as Date
        const found = [...challenges.values()].find((c) => c.id === id && c.expires_at > now)
        if (!found) return { rows: [], rowCount: 0 }
        challenges.delete(found.subject_id)
        return { rows: [{ id: found.id }], rowCount: 1 }
      }
      if (text.includes('DELETE FROM phone_verification_challenges WHERE id = $1')) {
        const id = String(values[0])
        for (const [k, v] of challenges.entries()) {
          if (v.id === id) challenges.delete(k)
        }
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }

    let commits = 0
    let rollbacks = 0
    const fakePgPool: DatabasePool = {
      query: vi.fn(executeSql) as DatabasePool['query'],
      connect: vi.fn(),
      end: vi.fn(async () => {}),
      transaction: vi.fn(async (): Promise<DatabaseTransaction> => {
        timeline.push('tx:begin')
        return {
          query: vi.fn(executeSql) as DatabaseTransaction['query'],
          commit: vi.fn(async () => {
            commits += 1
            timeline.push('tx:commit')
          }),
          rollback: vi.fn(async () => {
            rollbacks += 1
            timeline.push('tx:rollback')
          }),
          release: vi.fn(),
        }
      }),
    }

    setPool(fakePgPool)

    let capturedMessage = ''
    let failNextSend = false
    const { sms } = createSpySms({
      send: vi.fn<SMSProvider['send']>(async (to, message) => {
        timeline.push('sms:send')
        // Verify the DB transaction committed BEFORE external SMS network I/O started!
        expect(commits).toBeGreaterThanOrEqual(1)
        if (failNextSend) {
          throw new Error('upstream SMS outage')
        }
        capturedMessage = message
        return { id: `msg-${to}`, status: 'sent', to }
      }),
    })
    const extractCapturedCode = (): string => {
      const match = /\b(\d{6})\b/.exec(capturedMessage)
      if (!match) throw new Error(`No 6-digit code in SMS: ${capturedMessage}`)
      return match[1]
    }

    const onVerified = vi.fn(async () => {
      timeline.push('onVerified')
    })

    const provider = createProvider({
      sms,
      store: createDatabasePhoneVerificationStore(),
      hashSecret: 'pg-test-secret',
      maxAttempts: 2,
      resendCooldownSeconds: 0,
      onVerified,
    })

    await provider.requestCode({ subjectId: 'user-pg', phone: '+14155552671' })

    // Advisory locks acquired in strict lexicographical order: global < phone < subject
    expect(lockKeysExecuted).toEqual([
      'molecule:phone-verify:global',
      'molecule:phone-verify:phone:+14155552671',
      'molecule:phone-verify:subject:user-pg',
    ])
    expect(timeline.indexOf('tx:commit')).toBeGreaterThan(-1)
    expect(timeline.indexOf('sms:send')).toBeGreaterThan(timeline.indexOf('tx:commit'))
    expect(rollbacks).toBe(0)

    // Wrong confirmCode must COMMIT the attempt increment (not roll it back!)
    lockKeysExecuted.length = 0
    timeline.length = 0
    const realCode = extractCapturedCode()
    const wrongCode = realCode === '000000' ? '111111' : '000000'
    await expect(
      provider.confirmCode({ subjectId: 'user-pg', code: wrongCode }),
    ).rejects.toMatchObject({ code: 'invalid_code', remainingAttempts: 1 })
    expect(lockKeysExecuted).toEqual(['molecule:phone-verify:subject:user-pg'])
    expect(commits).toBe(2)
    expect(rollbacks).toBe(0)
    expect(challenges.get('user-pg')?.attempts).toBe(1)

    // Valid confirmCode commits consume + setVerifiedRecord BEFORE running onVerified
    lockKeysExecuted.length = 0
    timeline.length = 0
    const confirmed = await provider.confirmCode({ subjectId: 'user-pg', code: realCode })
    expect(confirmed.verified).toBe(true)
    expect(lockKeysExecuted).toEqual(['molecule:phone-verify:subject:user-pg'])
    expect(commits).toBe(3)
    expect(rollbacks).toBe(0)
    expect(timeline.indexOf('onVerified')).toBeGreaterThan(timeline.indexOf('tx:commit'))
    expect(onVerified).toHaveBeenCalledTimes(1)

    // Failed sms.send after tx commit cleans up reserved send event & challenge in DB
    failNextSend = true
    const eventsBeforeFail = events.length
    await expect(
      provider.requestCode({ subjectId: 'user-pg-fail', phone: '+14155552672' }),
    ).rejects.toMatchObject({ code: 'delivery_failed', httpStatus: 502 })
    expect(challenges.has('user-pg-fail')).toBe(false)
    expect(events).toHaveLength(eventsBeforeFail)

    // With globalLimit: false, advisory locks omit the global key while staying sorted
    failNextSend = false
    lockKeysExecuted.length = 0
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const noGlobalProvider = createProvider({
      sms,
      store: createDatabasePhoneVerificationStore(),
      globalLimit: false,
      codeTtlSeconds: 60,
      resendCooldownSeconds: 0,
      now: () => new Date(nowMs),
    })
    await noGlobalProvider.requestCode({ subjectId: 'user-noglobal', phone: '+14155552673' })
    expect(lockKeysExecuted).toEqual([
      'molecule:phone-verify:phone:+14155552673',
      'molecule:phone-verify:subject:user-noglobal',
    ])

    // Expired confirmCode MUST commit the challenge deletion (not roll it back!)
    const commitsBeforeExpired = commits
    const rollbacksBeforeExpired = rollbacks
    nowMs += 61_000
    await expect(
      noGlobalProvider.confirmCode({ subjectId: 'user-noglobal', code: '123456' }),
    ).rejects.toMatchObject({ code: 'code_expired', httpStatus: 400 })
    expect(commits).toBe(commitsBeforeExpired + 1)
    expect(rollbacks).toBe(rollbacksBeforeExpired)
    expect(challenges.has('user-noglobal')).toBe(false)
  })

  it('supports standalone explicit options.pool transactions without bonding a global database pool', async () => {
    unbond('database')
    const timeline: string[] = []
    const lockKeys: string[] = []

    const standalonePool: DatabasePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      connect: vi.fn(),
      end: vi.fn(async () => {}),
      transaction: vi.fn(async (): Promise<DatabaseTransaction> => {
        timeline.push('tx:begin')
        return {
          query: vi.fn(async (sql: string, values?: unknown[]) => {
            if (sql.includes('pg_advisory_xact_lock')) {
              lockKeys.push(String(values?.[0]))
            }
            if (sql.includes('SELECT COUNT(*)')) {
              return { rows: [{ count: '0' }], rowCount: 1 }
            }
            return { rows: [], rowCount: 0 }
          }) as DatabaseTransaction['query'],
          commit: vi.fn(async () => {
            timeline.push('tx:commit')
          }),
          rollback: vi.fn(async () => {
            timeline.push('tx:rollback')
          }),
          release: vi.fn(),
        }
      }),
    }

    const { sms } = createSpySms({
      send: vi.fn<SMSProvider['send']>(async (to) => {
        timeline.push('sms:send')
        return { id: 'sms-standalone', status: 'sent', to }
      }),
    })

    const provider = createProvider({
      sms,
      store: createDatabasePhoneVerificationStore({ pool: standalonePool }),
    })

    const res = await provider.requestCode({ subjectId: 'u-solo', phone: '+14155556001' })
    expect(res.deliveryId).toBe('sms-standalone')
    expect(lockKeys).toEqual([
      'molecule:phone-verify:global',
      'molecule:phone-verify:phone:+14155556001',
      'molecule:phone-verify:subject:u-solo',
    ])
    expect(timeline).toEqual(['tx:begin', 'tx:commit', 'sms:send'])
  })

  it('caches non-PostgreSQL pools via WeakSet after SAVEPOINT rollback and ignores transient lock errors', async () => {
    // 1. SQLite-like pool: fails advisory lock once, rolls back to savepoint, then skips future probes
    const sqliteQueries: string[] = []
    const sqlitePool: DatabasePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      connect: vi.fn(),
      end: vi.fn(async () => {}),
      transaction: vi.fn(async (): Promise<DatabaseTransaction> => ({
        query: vi.fn(async (sql: string) => {
          sqliteQueries.push(sql)
          if (sql.includes('pg_advisory_xact_lock')) {
            throw new Error('SqliteError: no such function: pg_advisory_xact_lock')
          }
          return { rows: [], rowCount: 0 }
        }),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(),
      })),
    }

    const sqliteStore = createDatabasePhoneVerificationStore({ pool: sqlitePool })
    await sqliteStore.withLock?.(['molecule:phone-verify:subject:s1'], async () => 'first')
    await sqliteStore.withLock?.(['molecule:phone-verify:subject:s1'], async () => 'second')

    expect(sqliteQueries).toEqual([
      'SAVEPOINT mol_phone_verify_lock',
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'ROLLBACK TO SAVEPOINT mol_phone_verify_lock',
      'RELEASE SAVEPOINT mol_phone_verify_lock',
    ])

    // 2. PostgreSQL transient deadlock (40P01): rethrows WITHOUT disabling advisory locks for the pool
    let lockAttempts = 0
    const pgDeadlockPool: DatabasePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      connect: vi.fn(),
      end: vi.fn(async () => {}),
      transaction: vi.fn(async (): Promise<DatabaseTransaction> => ({
        query: vi.fn(async (sql: string) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            lockAttempts += 1
            if (lockAttempts === 1) {
              throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
            }
          }
          return { rows: [], rowCount: 0 }
        }),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(),
      })),
    }

    const pgStore = createDatabasePhoneVerificationStore({ pool: pgDeadlockPool })
    await expect(
      pgStore.withLock?.(['molecule:phone-verify:subject:dl'], async () => 'never'),
    ).rejects.toThrow('deadlock detected')
    expect(
      await pgStore.withLock?.(['molecule:phone-verify:subject:dl'], async () => 'recovered'),
    ).toBe('recovered')
    expect(lockAttempts).toBe(2)
  })

  it('skips in-process withOrderedLocks when getActiveTransaction() is already truthy (AB-BA deadlock prevention)', async () => {
    const mockTxPool: DatabasePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      connect: vi.fn(),
      end: vi.fn(async () => {}),
      transaction: vi.fn(async (): Promise<DatabaseTransaction> => ({
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(),
      })),
    }
    setPool(mockTxPool)

    let releaseFirst!: () => void
    let markFirstEntered!: () => void
    const enteredGate = new Promise<void>((resolve) => {
      markFirstEntered = resolve
    })
    const holdGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    let callNum = 0
    const baseStore = createMemoryPhoneVerificationStore()
    const blockingStore = {
      ...baseStore,
      async getChallenge(subjectId: string) {
        callNum += 1
        if (callNum === 1) {
          markFirstEntered()
          await holdGate
        }
        return baseStore.getChallenge(subjectId)
      },
    }

    const { sms } = createSpySms()
    const provider = createProvider({ sms, store: blockingStore })

    // First call acquires in-process withOrderedLocks for subject:u-abba and pauses inside the lock
    const firstPromise = provider.confirmCode({ subjectId: 'u-abba', code: '123456' })
    await enteredGate

    // Second call runs inside an active DB transaction: MUST skip withOrderedLocks instead of blocking
    const secondOutcome = await withTransaction(async () => {
      try {
        await provider.confirmCode({ subjectId: 'u-abba', code: '123456' })
        return 'unexpected-success'
      } catch (error) {
        return isPhoneVerificationError(error) ? error.code : 'other'
      }
    })
    expect(secondOutcome).toBe('code_not_found')

    releaseFirst()
    await expect(firstPromise).rejects.toMatchObject({ code: 'code_not_found' })
  })

  it('supports getVerifiedRecord hook and persistVerifiedRecord: false without touching store verified records', async () => {
    const { sms, lastCode } = createSpySms()
    let nowMs = Date.parse('2026-12-17T12:00:00Z')
    const profileTable = new Map<string, StoredPhoneVerificationRecord>()
    const baseStore = createMemoryPhoneVerificationStore()
    const storeGetVerifiedSpy = vi.spyOn(baseStore, 'getVerifiedRecord')
    const storeSetVerifiedSpy = vi.spyOn(baseStore, 'setVerifiedRecord')
    const verifyReauth = vi.fn(({ currentPassword }) => currentPassword === 'pw-ok')

    const provider = createProvider({
      sms,
      store: baseStore,
      resendCooldownSeconds: 0,
      changeCooldownHours: 24,
      verifyReauth,
      persistVerifiedRecord: false,
      getVerifiedRecord: (subjectId) => profileTable.get(subjectId) ?? null,
      onVerified: async ({ subjectId, phone, verifiedAt }) => {
        profileTable.set(subjectId, { subjectId, phone, verifiedAt })
      },
      now: () => new Date(nowMs),
    })

    // Initial verification persists only via onVerified (never store.setVerifiedRecord)
    await provider.requestCode({ subjectId: 'u-profile', phone: '+14155553001' })
    await provider.confirmCode({ subjectId: 'u-profile', code: lastCode() })

    expect(storeSetVerifiedSpy).not.toHaveBeenCalled()
    expect(storeGetVerifiedSpy).not.toHaveBeenCalled()
    expect(profileTable.get('u-profile')?.phone).toBe('+14155553001')

    // getStatus reads from custom getVerifiedRecord
    const status = await provider.getStatus('u-profile')
    expect(status.verified).toBe(true)
    expect(status.phone).toBe('+14155553001')
    expect(status.cooldownEndsAt).toEqual(new Date(nowMs + 24 * 3600 * 1000))
    expect(storeGetVerifiedSpy).not.toHaveBeenCalled()

    // Change cooldown uses custom getVerifiedRecord
    nowMs += 3600_000
    await expect(
      provider.requestCode({ subjectId: 'u-profile', phone: '+14155553002' }),
    ).rejects.toMatchObject({ code: 'change_cooldown', httpStatus: 429 })

    // After cooldown, replacement triggers verifyReauth based on custom getVerifiedRecord
    nowMs += 24 * 3600_000
    await expect(
      provider.requestCode({ subjectId: 'u-profile', phone: '+14155553002' }),
    ).rejects.toMatchObject({ code: 'reauth_required', httpStatus: 403 })

    await provider.requestCode({
      subjectId: 'u-profile',
      phone: '+14155553002',
      currentPassword: 'pw-ok',
    })
    await provider.confirmCode({ subjectId: 'u-profile', code: lastCode() })
    expect(profileTable.get('u-profile')?.phone).toBe('+14155553002')
    expect(storeSetVerifiedSpy).not.toHaveBeenCalled()
    expect(storeGetVerifiedSpy).not.toHaveBeenCalled()
  })

  it('logs OTP in devFallback mode outside production and throws 503 not_configured in production or when disabled', async () => {
    const originalNodeEnv = process.env.NODE_ENV
    try {
      // 1. Default (devFallback disabled) with no sms option and no bonded @molecule/api-sms -> 503 not_configured + rollback
      process.env.NODE_ENV = 'development'
      unbond('sms')
      const storeDisabled = createMemoryPhoneVerificationStore()
      const analyticsTrack = vi.fn(async () => {})
      bond('analytics', {
        identify: vi.fn(async () => {}),
        track: analyticsTrack,
        page: vi.fn(async () => {}),
      })
      const providerDisabled = createProvider({ store: storeDisabled, resendCooldownSeconds: 0 })

      await expect(
        providerDisabled.requestCode({ subjectId: 'u-nc', phone: '+14155554001' }),
      ).rejects.toMatchObject({
        code: 'not_configured',
        httpStatus: 503,
      })
      expect(await storeDisabled.getChallenge('u-nc')).toBeNull()
      expect(await storeDisabled.countSendEvents({ subjectId: 'u-nc', since: new Date(0) })).toBe(0)
      expect(analyticsTrack).toHaveBeenCalled()

      // 2. devFallback: 'log' in non-production logs code & phone and supports full confirmCode round-trip
      const loggerInfo = vi.fn()
      bond('logger', {
        trace: vi.fn(),
        debug: vi.fn(),
        info: loggerInfo,
        warn: vi.fn(),
        error: vi.fn(),
      })

      const storeDev = createMemoryPhoneVerificationStore()
      const providerDev = createProvider({
        store: storeDev,
        devFallback: 'log',
        hashSecret: 'dev-pepper',
      })
      const devResult = await providerDev.requestCode({
        subjectId: 'u-dev',
        phone: '+14155554002',
      })
      expect(devResult.phone).toBe('+14155554002')
      expect(devResult.maskedPhone).toBe('+14•••••4002')
      expect(devResult.deliveryId).toBeUndefined()
      expect(devResult.resendAfterSeconds).toBe(30)
      expect(loggerInfo).toHaveBeenCalledTimes(1)

      const loggedMessage = String(loggerInfo.mock.calls[0]?.[0] ?? '')
      expect(loggedMessage).toContain('+14155554002')
      const codeMatch = /\b(\d{6})\b/.exec(loggedMessage)
      expect(codeMatch).not.toBeNull()

      const confirmed = await providerDev.confirmCode({
        subjectId: 'u-dev',
        code: codeMatch![1],
      })
      expect(confirmed.verified).toBe(true)
      expect(confirmed.phone).toBe('+14155554002')

      // 3. devFallback: true MUST NOT activate when NODE_ENV === 'production' -> 503 not_configured + rollback
      process.env.NODE_ENV = 'production'
      loggerInfo.mockClear()
      const storeProd = createMemoryPhoneVerificationStore()
      const providerProd = createProvider({ store: storeProd, devFallback: true })
      await expect(
        providerProd.requestCode({ subjectId: 'u-prod', phone: '+14155554003' }),
      ).rejects.toMatchObject({
        code: 'not_configured',
        httpStatus: 503,
      })
      expect(loggerInfo).not.toHaveBeenCalled()
      expect(await storeProd.getChallenge('u-prod')).toBeNull()
      expect(await storeProd.countSendEvents({ subjectId: 'u-prod', since: new Date(0) })).toBe(0)

      // 4. When a bonded @molecule/api-sms provider exists, uses it even if devFallback is enabled
      process.env.NODE_ENV = 'development'
      const { sms, sent } = createSpySms()
      setSmsProvider(sms)
      const providerBonded = createProvider({ devFallback: true })
      const bondedRes = await providerBonded.requestCode({
        subjectId: 'u-bonded',
        phone: '+14155554004',
      })
      expect(bondedRes.deliveryId).toBe('sms-1')
      expect(sent).toHaveLength(1)
      expect(loggerInfo).not.toHaveBeenCalled()
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = originalNodeEnv
      }
    }
  })
})
