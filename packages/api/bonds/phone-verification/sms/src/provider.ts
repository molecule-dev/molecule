/**
 * SMS-backed implementation of {@link PhoneVerificationProvider}.
 *
 * @module
 */

import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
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
import { getProvider as getSmsProvider } from '@molecule/api-sms'

import { normalizeE164Phone } from './normalize.js'
import { createMemoryPhoneVerificationStore } from './stores.js'
import type { PhoneVerificationRateLimit, SmsPhoneVerificationConfig } from './types.js'

const DEFAULT_CODE_LENGTH = 6
const DEFAULT_CODE_TTL_SECONDS = 600
const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_RESEND_COOLDOWN_SECONDS = 30
const DEFAULT_CHANGE_COOLDOWN_HOURS = 24
const DEFAULT_PER_SUBJECT_LIMIT: PhoneVerificationRateLimit = { max: 3, windowSeconds: 3600 }
const DEFAULT_PER_PHONE_LIMIT: PhoneVerificationRateLimit = { max: 3, windowSeconds: 3600 }
const DEFAULT_GLOBAL_LIMIT: PhoneVerificationRateLimit = { max: 100, windowSeconds: 3600 }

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
 */
function createOrderedLock(): <T>(keys: string[], fn: () => Promise<T>) => Promise<T> {
  const lockTails = new Map<string, Promise<void>>()

  return async function withOrderedLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const orderedKeys = [...new Set(keys)].sort()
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
      return await fn()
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
  const perSubjectLimit =
    config.perSubjectLimit === undefined ? DEFAULT_PER_SUBJECT_LIMIT : config.perSubjectLimit
  const perPhoneLimit =
    config.perPhoneLimit === undefined ? DEFAULT_PER_PHONE_LIMIT : config.perPhoneLimit
  const globalLimit = config.globalLimit === undefined ? DEFAULT_GLOBAL_LIMIT : config.globalLimit
  const messageTemplate = config.messageTemplate ?? defaultMessageTemplate
  const nowFn = config.now ?? (() => new Date())
  const fallbackSecret = randomBytes(32).toString('hex')
  const resolvePepper = (): string =>
    config.hashSecret ??
    process.env.PHONE_VERIFICATION_SECRET ??
    process.env.JWT_SECRET ??
    fallbackSecret

  const withOrderedLocks = createOrderedLock()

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
      const lockKeys = [`subject:${params.subjectId}`, `phone:${normalizedPhone}`]
      if (globalLimit) {
        lockKeys.push('global')
      }

      const { challengeId, expiresAt, message, reservedEventId } = await withOrderedLocks(
        lockKeys,
        async () => {
          const now = nowFn()
          const verifiedRecord = await store.getVerifiedRecord(params.subjectId)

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
                  { retryAfterSeconds },
                )
              }
            }
          }

          // 5. Sliding-window rate limits (per-subject, per-phone, global)
          if (perSubjectLimit) {
            const since = new Date(now.getTime() - perSubjectLimit.windowSeconds * 1000)
            const count = await store.countSendEvents({ subjectId: params.subjectId, since })
            if (count >= perSubjectLimit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'Too many verification codes requested. Please try again later.',
                { retryAfterSeconds: perSubjectLimit.windowSeconds },
              )
            }
          }

          if (perPhoneLimit) {
            const since = new Date(now.getTime() - perPhoneLimit.windowSeconds * 1000)
            const count = await store.countSendEvents({ phone: normalizedPhone, since })
            if (count >= perPhoneLimit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'Too many verification codes sent to this phone number. Please try again later.',
                { retryAfterSeconds: perPhoneLimit.windowSeconds },
              )
            }
          }

          if (globalLimit) {
            const since = new Date(now.getTime() - globalLimit.windowSeconds * 1000)
            const count = await store.countSendEvents({ since })
            if (count >= globalLimit.max) {
              throw new PhoneVerificationError(
                'rate_limited',
                'SMS verification is temporarily busy. Please try again later.',
                { retryAfterSeconds: globalLimit.windowSeconds },
              )
            }
          }

          // 6. Generate cryptographic OTP, store salted HMAC hash, and reserve quota atomically
          const newChallengeId = randomUUID()
          const codeSalt = randomBytes(16).toString('hex')
          const code = randomInt(0, 10 ** codeLength)
            .toString()
            .padStart(codeLength, '0')
          const codeHash = hashVerificationCode(
            resolvePepper(),
            codeSalt,
            newChallengeId,
            normalizedPhone,
            code,
          )
          const challengeExpiresAt = new Date(now.getTime() + codeTtlSeconds * 1000)
          const formattedMessage = messageTemplate({
            code,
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
            await store.deleteChallengesForSubject(params.subjectId)
            throw error
          }

          return {
            challengeId: newChallengeId,
            expiresAt: challengeExpiresAt,
            message: formattedMessage,
            reservedEventId: eventId,
          }
        },
      )

      // 7. Dispatch via @molecule/api-sms outside the lock; roll back challenge & quota on failure
      let deliveryId: string | undefined
      try {
        const smsProvider = config.sms ?? getSmsProvider()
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
        await withOrderedLocks(lockKeys, async () => {
          const currentChallenge = await store.getChallenge(params.subjectId)
          if (!currentChallenge || currentChallenge.id === challengeId) {
            await store.deleteChallengesForSubject(params.subjectId)
          }
          if (typeof reservedEventId === 'string' && store.deleteSendEvent) {
            await store.deleteSendEvent(reservedEventId)
          }
        })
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
      const { phone, verifiedAt } = await withOrderedLocks(
        [`subject:${params.subjectId}`],
        async () => {
          const now = nowFn()
          const challenge = await store.getChallenge(params.subjectId)
          if (!challenge) {
            throw new PhoneVerificationError(
              'code_not_found',
              'No active verification code was found. Request a new code.',
            )
          }

          if (now.getTime() >= challenge.expiresAt.getTime()) {
            await store.deleteChallengesForSubject(params.subjectId)
            throw new PhoneVerificationError(
              'code_expired',
              'This verification code has expired. Request a new code.',
            )
          }

          if (params.phone !== undefined) {
            const expectedPhone = normalizePhone(params.phone)
            if (expectedPhone !== challenge.phone) {
              throw new PhoneVerificationError(
                'code_not_found',
                'No active verification code matches this phone number.',
              )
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
              throw new PhoneVerificationError(
                'too_many_attempts',
                'Too many incorrect attempts. Request a new verification code.',
                { remainingAttempts: 0 },
              )
            }
            const remainingAttempts = Math.max(0, challenge.maxAttempts - attempts)
            throw new PhoneVerificationError(
              'invalid_code',
              'The verification code is incorrect. Try again.',
              { remainingAttempts },
            )
          }

          const consumed = await store.consumeChallenge(challenge.id, now)
          if (!consumed) {
            throw new PhoneVerificationError(
              'code_not_found',
              'This verification code has already been used or expired.',
            )
          }

          await store.setVerifiedRecord(params.subjectId, challenge.phone, now)
          return { phone: challenge.phone, verifiedAt: now }
        },
      )

      if (config.onVerified) {
        await config.onVerified({
          subjectId: params.subjectId,
          phone,
          verifiedAt,
        })
      }

      return {
        verified: true,
        phone,
        verifiedAt,
      }
    },

    async getStatus(subjectId: string): Promise<PhoneVerificationStatus> {
      const now = nowFn()
      const [verifiedRecord, challenge] = await Promise.all([
        store.getVerifiedRecord(subjectId),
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
      await withOrderedLocks([`subject:${subjectId}`], () =>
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
