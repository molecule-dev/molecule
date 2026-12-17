/**
 * Phone number verification interface for molecule.dev.
 *
 * Provides a swappable server-side interface for SMS/OTP phone number verification
 * with typed error codes, rate limiting, attempt tracking, and cooldown semantics.
 * Bond a concrete implementation such as `@molecule/api-phone-verification-sms`
 * via `setProvider()`.
 *
 * @remarks
 * **Verification codes are SERVER-SIDE secrets — they must NEVER be returned to the browser.**
 * Store only hashed codes server-side, enforce per-subject / per-phone / global send limits
 * to prevent SMS toll fraud, and invalidate challenges atomically after `maxAttempts` wrong
 * guesses. When replacing an already-verified number, require re-authentication and enforce
 * a change cooldown.
 *
 * @example
 * ```ts
 * import { Router } from 'express'
 * import {
 *   confirmPhoneCode,
 *   getPhoneVerificationStatus,
 *   isPhoneVerificationError,
 *   requestPhoneCode,
 * } from '@molecule/api-phone-verification'
 *
 * const router = Router()
 *
 * router.get('/phone-verification/status', async (req, res) => {
 *   const status = await getPhoneVerificationStatus(req.user.id)
 *   res.json(status)
 * })
 *
 * router.post('/phone-verification/request', async (req, res) => {
 *   try {
 *     const result = await requestPhoneCode({
 *       subjectId: req.user.id,
 *       phone: req.body.phone,
 *       currentPhone: req.user.phone,
 *       currentPassword: req.body.currentPassword,
 *       twoFactorCode: req.body.twoFactorCode,
 *     })
 *     res.json(result)
 *   } catch (error) {
 *     if (isPhoneVerificationError(error)) {
 *       return res.status(error.httpStatus).json({
 *         error: error.message,
 *         code: error.code,
 *         retryAfterSeconds: error.retryAfterSeconds,
 *       })
 *     }
 *     throw error
 *   }
 * })
 *
 * router.post('/phone-verification/confirm', async (req, res) => {
 *   try {
 *     const result = await confirmPhoneCode({
 *       subjectId: req.user.id,
 *       code: req.body.code,
 *       phone: req.body.phone,
 *     })
 *     res.json(result)
 *   } catch (error) {
 *     if (isPhoneVerificationError(error)) {
 *       return res.status(error.httpStatus).json({
 *         error: error.message,
 *         code: error.code,
 *         remainingAttempts: error.remainingAttempts,
 *       })
 *     }
 *     throw error
 *   }
 * })
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
