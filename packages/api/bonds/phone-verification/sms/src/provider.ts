/**
 * SMS-backed implementation of {@link PhoneVerificationProvider}.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type * as DatabaseApi from '@molecule/api-database'
import {
  maskPhoneNumber,
  type PhoneVerificationConfirmParams,
  type PhoneVerificationConfirmResult,
  PhoneVerificationError,
  type PhoneVerificationProvider,
  type PhoneVerificationRequestParams,
  type PhoneVerificationRequestResult,
  type PhoneVerificationStatus,
} from '@molecule/api-phone-verification'
import {
  getProvider as getSmsProvider,
  hasProvider as hasSmsProvider,
  type SMSProvider,
} from '@molecule/api-sms'

import { normalizeE164Phone } from './normalize.js'
import { createMemoryPhoneVerificationStore } from './stores.js'
import type {
  PhoneVerificationRateLimit,
  SmsPhoneVerificationConfig,
  StoredPhoneVerificationRecord,
} from './types.js'

const DEFAULT_CODE_LENGTH = 6
const DEFAULT_CODE_TTL_SECONDS = 600
const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_RESEND_COOLDOWN_SECONDS = 30
const DEFAULT_CHANGE_COOLDOWN_HOURS = 24
const DEFAULT_PER_SUBJECT_LIMIT: PhoneVerificationRateLimit = { max: 3, windowSeconds: 3600 }
const DEFAULT_PER_PHONE_LIMIT: PhoneVerificationRateLimit = { max: 3, windowSeconds: 3600 }
const DEFAULT_GLOBAL_LIMIT: PhoneVerificationRateLimit = { max: 100, windowSeconds: 3600 }

/** Type guard distinguishing an array of rate-limit windows from a single window object. */
function isRateLimitArray(
  value: PhoneVerificationRateLimit | readonly PhoneVerificationRateLimit[],
): value is readonly PhoneVerificationRateLimit[] {
  return Array.isArray(value)
}

/** Normalizes a single/array/disabled rate-limit config option into an ordered window list. */
function normalizeRateLimits(
  value: PhoneVerificationRateLimit | readonly PhoneVerificationRateLimit[] | false | undefined,
  fallback: PhoneVerificationRateLimit,
): readonly PhoneVerificationRateLimit[] {
  if (value === undefined) return [fallback]
  if (value === false) return []
  return isRateLimitArray(value) ? value : [value]
}

let databaseModulePromise: Promise<typeof DatabaseApi | null> | undefined

/**
 * Checks whether an enclosing `@molecule/api-database` transaction is currently active in this
 * async context without importing the optional peer dependency at module load time.
 */
async function hasActiveDatabaseTransaction(): Promise<boolean> {
  databaseModulePromise ??= import('@molecule/api-database').catch((_error) => {
    // Intentional fallback: `@molecule/api-database` is an optional peer dependency.
    return null
  })
  const db = await databaseModulePromise
  if (!db || typeof db.getActiveTransaction !== 'function') {
    return false
  }
  return Boolean(db.getActiveTransaction())
}

/** Computes the salted HMAC-SHA256 digest for a phone verification challenge code. */
function hashVerificationCode(
  pepper: string,
  salt: string,
  challengeId: string,
  phone: string,
  code: string,
): string {
  return createHmac('sha256', `${pepper}:${salt}`)
    .update(`${challengeId}:${phone}:${code}`)
    .digest('hex')
}

/** Compares two equal-length hex digests in constant time. */
function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

/** Default plain-text SMS body for a verification code. */
function defaultMessageTemplate({
  code,
  expiresInMinutes,
}: {
  code: string
  expiresInMinutes: number
}): string {
  return `Your verification code is ${code}. It expires in ${expiresInMinutes} minutes.`
}

/**
 * Creates an in-process keyed async mutex helper that deduplicates and lexicographically
 * sorts lock keys before acquiring them, preventing deadlocks across multi-key critical sections.
 * Keys already held by the current async execution context are skipped for re-entrancy safety.
 */
function createOrderedLock(): <T>(keys: readonly string[], fn: () => Promise<T>) => Promise<T> {
  const lockTails = new Map<string, Promise<void>>()
  const heldLocks = new AsyncLocalStorage<Set<string>>()

  return async function withOrderedLocks<T>(
    keys: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const currentHeld = heldLocks.getStore()
    const orderedKeys = [...new Set(keys)].filter((key) => !currentHeld?.has(key)).sort()
    if (orderedKeys.length === 0) {
      return fn()
    }
    const releases: Array<() => void> = []

    try {
      for (const key of orderedKeys) {
        const previous = lockTails.get(key)
        let release!: () => void
        const current = new Promise<void>((resolve) => {
          release = resolve
        })
        const tail = previous ? previous.then(() => current) : current
        lockTails.set(key, tail)
        releases.push(() => {
          release()
          if (lockTails.get(key) === tail) {
            lockTails.delete(key)
          }
        })
        if (previous) {
          await previous
        }
      }
      const nextHeld = new Set(currentHeld)
      for (const key of orderedKeys) {
        nextHeld.add(key)
      }
      return await heldLocks.run(nextHeld, fn)
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        releases[i]()
      }
    }
  }
}

/**
 * Creates an SMS-backed {@link PhoneVerificationProvider}.
 *
 * Generates cryptographic numeric OTPs, stores only salted HMAC-SHA256 digests, enforces
 * per-subject / per-phone / global send caps, resend cooldowns, replacement change cooldowns,
 * atomic max-attempt invalidation, and optional re-authentication and phone-uniqueness hooks.
 *
 * @param config - Provider configuration. All options have safe defaults.
 * @returns A configured `PhoneVerificationProvider`.
 */
export function createProvider(config: SmsPhoneVerificationConfig = {}): PhoneVerificationProvider {
  const store = config.store ?? createMemoryPhoneVerificationStore()
  const codeLength = config.codeLength ?? DEFAULT_CODE_LENGTH
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 10) {
    throw new Error(`Invalid codeLength ${codeLength}: must be an integer between 4 and 10.`)
  }
  const codeTtlSeconds = config.codeTtlSeconds ?? DEFAULT_CODE_TTL_SECONDS
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const resendCooldownSeconds = config.resendCooldownSeconds ?? DEFAULT_RESEND_COOLDOWN_SECONDS
  const changeCooldownHours = config.changeCooldownHours ?? DEFAULT_CHANGE_COOLDOWN_HOURS
  const perSubjectLimits = normalizeRateLimits(config.perSubjectLimit, DEFAULT_PER_SUBJECT_LIMIT)
  const perPhoneLimits = normalizeRateLimits(config.perPhoneLimit, DEFAULT_PER_PHONE_LIMIT)
  const globalLimits = normalizeRateLimits(config.globalLimit, DEFAULT_GLOBAL_LIMIT)
  const persistVerifiedRecord = config.persistVerifiedRecord ?? true
  const messageTemplate = config.messageTemplate ?? defaultMessageTemplate
  const nowFn = config.now ?? (() => new Date())
  const fallbackSecret = randomBytes(32).toString('hex')
  const resolvePepper = (): string =>
    config.hashSecret ??
    process.env.PHONE_VERIFICATION_SECRET ??
    process.env.JWT_SECRET ??
    fallbackSecret

  const withOrderedLocks = createOrderedLock()

  const readVerifiedRecord = (subjectId: string): Promise<StoredPhoneVerificationRecord | null> =>
    config.getVerifiedRecord
      ? Promise.resolve(config.getVerifiedRecord(subjectId))
      : store.getVerifiedRecord(subjectId)

  const withCriticalSection = async <T>(
    keys: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> => {
    const sortedKeys = [...new Set(keys)].sort()
    const runLocked = (): Promise<T> => (store.withLock ? store.withLock(sortedKeys, fn) : fn())

    // Skip the in-process mutex when a caller transaction is already active to prevent
    // AB-BA deadlocks between in-process locks and database connection/row locks.
    if (await hasActiveDatabaseTransaction()) {
      return runLocked()
    }
    return withOrderedLocks(sortedKeys, runLocked)
  }

  const normalizePhone = (raw: string): string => {
    if (config.normalizePhone) {
      try {
        const result = config.normalizePhone(raw)
        if (!result || typeof result !== 'string') {
          throw new PhoneVerificationError('invalid_phone', 'Invalid phone number.')
        }
        return result
      } catch (error) {
        if (error instanceof PhoneVerificationError) throw error
        throw new PhoneVerificationError(
          'invalid_phone',
          error instanceof Error ? error.message : 'Invalid phone number.',
          { cause: error },
        )
      }
    }
    return normalizeE164Phone(raw, {
      defaultCountryCode: config.defaultCountryCode,
      stripLeadingZero: config.stripLeadingZero,
    })
  }

  return {
    normalizePhone,

    async requestCode(
      params: PhoneVerificationRequestParams,
    ): Promise<PhoneVerificationRequestResult> {
      const normalizedPhone = normalizePhone(params.phone)
      const lockKeys = [
        `molecule:phone-verify:subject:${params.subjectId}`,
        `molecule:phone-verify:phone:${normalizedPhone}`,
      ]
      if (globalLimits.length > 0) {
        lockKeys.push('molecule:phone-verify:global')
      }

      const { challengeId, code, expiresAt, message, reservedEventId } = await withCriticalSection(
        lockKeys,
        async () => {
          const now = nowFn()
          const verifiedRecord = await readVerifiedRecord(params.subjectId)

          let existingPhone: string | undefined = verifiedRecord?.phone
          if (!existingPhone && params.currentPhone) {
            try {
              existingPhone = normalizePhone(params.currentPhone)
            } catch (_error) {
              // Intentional noop — treat an unparseable legacy phone string as a distinct number
              // so replacement checks still apply cleanly.
              existingPhone = params.currentPhone.trim()
            }
          }
          const isReplacement = Boolean(existingPhone && existingPhone !== normalizedPhone)

          // 1. Replacement change cooldown
          if (changeCooldownHours > 0 && verifiedRecord && isReplacement) {
            const cooldownEndMs =
              verifiedRecord.verifiedAt.getTime() + changeCooldownHours * 3600 * 1000
            if (now.getTime() < cooldownEndMs) {
              const retryAfterSeconds = Math.max(
                1,
                Math.ceil((cooldownEndMs - now.getTime()) / 1000),
              )
              throw new PhoneVerificationError(
                'change_cooldown',
                `Phone number was recently changed. Try again in ${Math.ceil(retryAfterSeconds / 3600)} hours.`,
                { retryAfterSeconds },
              )
            }
          }

          // 2. Re-authentication hook (on replacement or when requireReauthAlways is enabled)
          if (config.verifyReauth && (config.requireReauthAlways || isReplacement)) {
            const reauthOk = await config.verifyReauth(params)
            if (!reauthOk) {
              throw new PhoneVerificationError(
                'reauth_required',
                'Re-authentication is required before changing your verified phone number.',
              )
            }
          }

          // 3. Phone uniqueness hook (before spending an SMS)
          if (config.checkPhoneInUse) {
            const inUse = await config.checkPhoneInUse(normalizedPhone, params.subjectId)
            if (inUse) {
              throw new PhoneVerificationError(
                'phone_in_use',
                'This phone number is already associated with another account.',
              )
            }
          }

          // 4. Short resend cooldown for the same subject
          if (resendCooldownSeconds > 0) {
            const lastSendAt = await store.getLastSendAt(params.subjectId)
            if (lastSendAt) {
              const nextAllowedMs = lastSendAt.getTime() + resendCooldownSeconds * 1000
              if (now.getTime() < nextAllowedMs) {
                const retryAfterSeconds = Math.max(
                  1,
                  Math.ceil((nextAllowedMs - now.getTime()) / 1000),
                )
                throw new PhoneVerificationError(
                  'rate_limited',
                  `Please wait ${retryAfterSeconds} seconds before requesting another code.`,
                  {
                    retryAfterSeconds,
                    limitScope: 'cooldown',
                    windowSeconds: resendCooldownSeconds,
                  },
                )
              }
            }
          }

          // 5. Sliding-window rate limits (per-subject, per-phone, global; multi-window)
          for (const limit of perSubjectLimits) {
            const since = new Date(now.getTime() - limit.windowSeconds * 1000)
            const count = await store.countSendEvents({ subjectId: params.subjectId, since })
            if (count >= limit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'Too many verification codes requested. Please try again later.',
                {
                  retryAfterSeconds: limit.windowSeconds,
                  limitScope: 'subject',
                  windowSeconds: limit.windowSeconds,
                },
              )
            }
          }

          for (const limit of perPhoneLimits) {
            const since = new Date(now.getTime() - limit.windowSeconds * 1000)
            const count = await store.countSendEvents({ phone: normalizedPhone, since })
            if (count >= limit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'Too many verification codes sent to this phone number. Please try again later.',
                {
                  retryAfterSeconds: limit.windowSeconds,
                  limitScope: 'phone',
                  windowSeconds: limit.windowSeconds,
                },
              )
            }
          }

          for (const limit of globalLimits) {
            const since = new Date(now.getTime() - limit.windowSeconds * 1000)
            const count = await store.countSendEvents({ since })
            if (count >= limit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'SMS verification is temporarily busy. Please try again later.',
                {
                  retryAfterSeconds: limit.windowSeconds,
                  limitScope: 'global',
                  windowSeconds: limit.windowSeconds,
                },
              )
            }
          }

          // 6. Generate cryptographic OTP, store salted HMAC hash, and reserve quota atomically
          const newChallengeId = randomUUID()
          const codeSalt = randomBytes(16).toString('hex')
          const generatedCode = randomInt(0, 10 ** codeLength)
            .toString()
            .padStart(codeLength, '0')
          const codeHash = hashVerificationCode(
            resolvePepper(),
            codeSalt,
            newChallengeId,
            normalizedPhone,
            generatedCode,
          )
          const challengeExpiresAt = new Date(now.getTime() + codeTtlSeconds * 1000)
          const formattedMessage = messageTemplate({
            code: generatedCode,
            expiresInMinutes: Math.max(1, Math.ceil(codeTtlSeconds / 60)),
            phone: normalizedPhone,
            locale: params.locale,
          })

          await store.saveChallenge({
            id: newChallengeId,
            subjectId: params.subjectId,
            phone: normalizedPhone,
            codeSalt,
            codeHash,
            attempts: 0,
            maxAttempts,
            expiresAt: challengeExpiresAt,
            createdAt: now,
          })

          let eventId: string | void
          try {
            eventId = await store.recordSendEvent({
              subjectId: params.subjectId,
              phone: normalizedPhone,
              sentAt: now,
            })
          } catch (error) {
            try {
              await store.deleteChallengesForSubject(params.subjectId)
            } catch (_cleanupError) {
              // Inside a SQL transaction, rollback reverts saveChallenge automatically.
            }
            throw error
          }

          return {
            challengeId: newChallengeId,
            code: generatedCode,
            expiresAt: challengeExpiresAt,
            message: formattedMessage,
            reservedEventId: eventId,
          }
        },
      )

      const rollbackReservedRequest = async (): Promise<void> => {
        await withCriticalSection(
          [`molecule:phone-verify:subject:${params.subjectId}`],
          async () => {
            const currentChallenge = await store.getChallenge(params.subjectId)
            if (!currentChallenge || currentChallenge.id === challengeId) {
              await store.deleteChallengesForSubject(params.subjectId)
            }
            if (typeof reservedEventId === 'string' && store.deleteSendEvent) {
              await store.deleteSendEvent(reservedEventId)
            }
          },
        )
      }

      // 7. Dispatch via @molecule/api-sms outside the committed DB transaction & locks;
      //    handle devFallback or roll back challenge & quota cleanly on failure/unconfigured.
      let smsProvider: SMSProvider | undefined = config.sms
      if (!smsProvider && hasSmsProvider()) {
        try {
          smsProvider = getSmsProvider()
        } catch (_error) {
          smsProvider = undefined
        }
      }

      let deliveryId: string | undefined
      if (!smsProvider) {
        if (config.devFallback && process.env.NODE_ENV !== 'production') {
          getLogger().info(
            `[phone-verification] devFallback: verification code ${code} for ${normalizedPhone}`,
            { phone: normalizedPhone, code, expiresAt: expiresAt.toISOString() },
          )
        } else {
          await rollbackReservedRequest()
          const notConfiguredError = new PhoneVerificationError(
            'not_configured',
            'SMS delivery is not configured.',
            { httpStatus: 503 },
          )
          trackBondFailure({
            bond: 'phone-verification-sms',
            operation: 'requestCode',
            error: notConfiguredError,
          })
          throw notConfiguredError
        }
      } else {
        try {
          const smsResult = await smsProvider.send(
            normalizedPhone,
            message,
            config.from ? { from: config.from } : undefined,
          )
          if (smsResult.status === 'failed') {
            throw new Error(`SMS provider reported delivery status "failed" (id: ${smsResult.id}).`)
          }
          deliveryId = smsResult.id
        } catch (error) {
          await rollbackReservedRequest()
          trackBondFailure({
            bond: 'phone-verification-sms',
            operation: 'requestCode',
            error,
          })
          throw new PhoneVerificationError(
            'delivery_failed',
            'Could not send the verification SMS. Please try again.',
            { cause: error },
          )
        }
      }

      return {
        phone: normalizedPhone,
        maskedPhone: maskPhoneNumber(normalizedPhone),
        expiresAt,
        expiresInSeconds: codeTtlSeconds,
        resendAfterSeconds: resendCooldownSeconds,
        ...(deliveryId ? { deliveryId } : {}),
      }
    },

    async confirmCode(
      params: PhoneVerificationConfirmParams,
    ): Promise<PhoneVerificationConfirmResult> {
      // Return domain rejection errors instead of throwing inside the transaction so that
      // attempt increments and expired-challenge deletions COMMIT cleanly rather than rolling back.
      type ConfirmOutcome =
        { ok: true; phone: string; verifiedAt: Date } | { ok: false; error: PhoneVerificationError }

      const outcome = await withCriticalSection<ConfirmOutcome>(
        [`molecule:phone-verify:subject:${params.subjectId}`],
        async () => {
          const now = nowFn()
          const challenge = await store.getChallenge(params.subjectId)
          if (!challenge) {
            return {
              ok: false,
              error: new PhoneVerificationError(
                'code_not_found',
                'No active verification code was found. Request a new code.',
              ),
            }
          }

          if (now.getTime() >= challenge.expiresAt.getTime()) {
            await store.deleteChallengesForSubject(params.subjectId)
            return {
              ok: false,
              error: new PhoneVerificationError(
                'code_expired',
                'This verification code has expired. Request a new code.',
              ),
            }
          }

          if (params.phone !== undefined) {
            const expectedPhone = normalizePhone(params.phone)
            if (expectedPhone !== challenge.phone) {
              return {
                ok: false,
                error: new PhoneVerificationError(
                  'code_not_found',
                  'No active verification code matches this phone number.',
                ),
              }
            }
          }

          const cleanedCode =
            typeof params.code === 'string' ? params.code.replace(/[\s-]+/g, '') : ''
          const candidateHash = hashVerificationCode(
            resolvePepper(),
            challenge.codeSalt,
            challenge.id,
            challenge.phone,
            cleanedCode,
          )
          const formatValid = /^\d+$/.test(cleanedCode) && cleanedCode.length === codeLength
          const matches = formatValid && safeEqualHex(candidateHash, challenge.codeHash)

          if (!matches) {
            const { attempts, exhausted } = await store.incrementAttempts(
              challenge.id,
              challenge.maxAttempts,
            )
            if (exhausted) {
              return {
                ok: false,
                error: new PhoneVerificationError(
                  'too_many_attempts',
                  'Too many incorrect attempts. Request a new verification code.',
                  { remainingAttempts: 0 },
                ),
              }
            }
            const remainingAttempts = Math.max(0, challenge.maxAttempts - attempts)
            return {
              ok: false,
              error: new PhoneVerificationError(
                'invalid_code',
                'The verification code is incorrect. Try again.',
                { remainingAttempts },
              ),
            }
          }

          const consumed = await store.consumeChallenge(challenge.id, now)
          if (!consumed) {
            return {
              ok: false,
              error: new PhoneVerificationError(
                'code_not_found',
                'This verification code has already been used or expired.',
              ),
            }
          }

          if (persistVerifiedRecord) {
            await store.setVerifiedRecord(params.subjectId, challenge.phone, now)
          }
          return { ok: true, phone: challenge.phone, verifiedAt: now }
        },
      )

      if (!outcome.ok) {
        throw outcome.error
      }

      if (config.onVerified) {
        await config.onVerified({
          subjectId: params.subjectId,
          phone: outcome.phone,
          verifiedAt: outcome.verifiedAt,
        })
      }

      return {
        verified: true,
        phone: outcome.phone,
        verifiedAt: outcome.verifiedAt,
      }
    },

    async getStatus(subjectId: string): Promise<PhoneVerificationStatus> {
      const now = nowFn()
      const [verifiedRecord, challenge] = await Promise.all([
        readVerifiedRecord(subjectId),
        store.getChallenge(subjectId),
      ])

      const activeChallenge =
        challenge && challenge.expiresAt.getTime() > now.getTime() ? challenge : null

      let cooldownEndsAt: Date | undefined
      if (changeCooldownHours > 0 && verifiedRecord) {
        const end = new Date(
          verifiedRecord.verifiedAt.getTime() + changeCooldownHours * 3600 * 1000,
        )
        if (end.getTime() > now.getTime()) {
          cooldownEndsAt = end
        }
      }

      return {
        verified: Boolean(verifiedRecord),
        ...(verifiedRecord
          ? { phone: verifiedRecord.phone, verifiedAt: verifiedRecord.verifiedAt }
          : {}),
        ...(activeChallenge
          ? {
              pendingPhone: activeChallenge.phone,
              pendingExpiresAt: activeChallenge.expiresAt,
            }
          : {}),
        ...(cooldownEndsAt ? { cooldownEndsAt } : {}),
      }
    },

    async revokePending(subjectId: string): Promise<void> {
      await withCriticalSection([`molecule:phone-verify:subject:${subjectId}`], () =>
        store.deleteChallengesForSubject(subjectId),
      )
    },
  }
}

/**
 * Default SMS phone verification provider using the bonded `@molecule/api-sms` provider
 * and an in-memory store. For production multi-instance APIs, bond
 * `createProvider({ store: createDatabasePhoneVerificationStore() })`.
 */
export const provider: PhoneVerificationProvider = createProvider()
