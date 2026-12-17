import { describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { isPhoneVerificationError } from '@molecule/api-phone-verification'
import type { SMSProvider } from '@molecule/api-sms'

import {
  createDatabasePhoneVerificationStore,
  createMemoryPhoneVerificationStore,
  createProvider,
  getPhoneVerificationMigrationSql,
  normalizeE164Phone,
  PHONE_VERIFICATION_MIGRATION_SQL,
} from '../index.js'

function createSpySms(override?: Partial<SMSProvider>): {
  sms: SMSProvider
  sent: Array<{ to: string; message: string; from?: string }>
  lastCode: () => string
} {
  const sent: Array<{ to: string; message: string; from?: string }> = []
  const sms: SMSProvider = {
    send: vi.fn(async (to, message, options) => {
      sent.push({ to, message, from: options?.from })
      return { id: `sms-${sent.length}`, status: 'sent', to }
    }),
    sendBulk: vi.fn(async () => ({ results: [], total: 0, successful: 0, failed: 0 })),
    getStatus: vi.fn(async (id) => ({ id, status: 'delivered' })),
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
    const fakePool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (text.includes('SELECT COUNT(*)')) return { rows: [{ count: '0' }], rowCount: 1 }
        if (text.includes('RETURNING attempts')) return { rows: [{ attempts: 1 }], rowCount: 1 }
        if (text.includes('RETURNING id')) return { rows: [{ id: 'c1' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
      connect: vi.fn(),
      end: vi.fn(),
    }

    const dbStore = createDatabasePhoneVerificationStore({
      pool: fakePool as unknown as Parameters<
        typeof createDatabasePhoneVerificationStore
      >[0]['pool'],
    })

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
    const fakePool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (text.includes('RETURNING attempts')) {
          return { rows: nextAttemptsRows, rowCount: nextAttemptsRows.length }
        }
        return { rows: [], rowCount: 0 }
      }),
      connect: vi.fn(),
      end: vi.fn(),
    }

    const dbStore = createDatabasePhoneVerificationStore({
      pool: fakePool as unknown as Parameters<
        typeof createDatabasePhoneVerificationStore
      >[0]['pool'],
    })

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
      send: vi.fn(async (to, message) => {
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
      send: vi.fn(async (to) => {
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
      send: vi.fn(async (to) => {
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
})
