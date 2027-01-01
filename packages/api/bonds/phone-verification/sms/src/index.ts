/**
 * SMS-backed phone verification provider for molecule.dev.
 *
 * Implements `@molecule/api-phone-verification` on top of any bonded `@molecule/api-sms`
 * transport (Twilio, AWS SNS, Vonage, etc.), with zero third-party runtime dependencies.
 *
 * @example
 * ```ts
 * import { findOne } from '@molecule/api-database'
 * import { setProvider } from '@molecule/api-phone-verification'
 * import {
 *   createDatabasePhoneVerificationStore,
 *   createProvider,
 * } from '@molecule/api-phone-verification-sms'
 * import { checkPassword } from '@molecule/api-resource-user'
 *
 * // Bond your @molecule/api-sms provider first, and apply PHONE_VERIFICATION_MIGRATION_SQL.
 * setProvider(
 *   createProvider({
 *     store: createDatabasePhoneVerificationStore(),
 *     hashSecret: process.env.PHONE_VERIFICATION_SECRET,
 *     verifyReauth: ({ subjectId, currentPassword }) =>
 *       checkPassword(subjectId, currentPassword ?? ''),
 *     checkPhoneInUse: async (phone, subjectId) =>
 *       (await findOne('phone_verification_records', [
 *         { field: 'phone', operator: '=', value: phone },
 *         { field: 'subject_id', operator: '!=', value: subjectId },
 *       ])) !== null,
 *   }),
 * )
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Database store & migration:** bond `@molecule/api-sms`, pass `createDatabasePhoneVerificationStore()` in prod, and run `PHONE_VERIFICATION_MIGRATION_SQL` / `getPhoneVerificationMigrationSql()`.
 * - **Stable `hashSecret` & password reauth:** set `PHONE_VERIFICATION_SECRET` as `hashSecret` (without `hashSecret` or `JWT_SECRET`, a per-process fallback invalidates pending OTPs on restart) and wire `verifyReauth` to `checkPassword(subjectId, currentPassword ?? '')` (`@molecule/api-resource-user`) before replacing a verified phone (`403 reauth_required`).
 * - **Unique phone & persistence:** wire `checkPhoneInUse` against `phone_verification_records` (`subject_id != subjectId`, `409 phone_in_use`); DB store auto-persists records (delete by `subject_id` on user delete).
 * - **Per-user route throttling & masking:** throttle `/request` and `/confirm` by authenticated `userId` (not raw `req.ip` without `TRUST_PROXY`) and return `maskPhoneNumber()` on status endpoints.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './normalize.js'
export * from './provider.js'
export * from './stores.js'
export * from './types.js'
