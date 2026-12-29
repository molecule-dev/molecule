/**
 * Referral program core interface for molecule.dev.
 *
 * Defines the standard interface for referral providers: give a user a
 * shareable code, attribute a new user's signup to the code's owner, move the
 * referral through `pending → qualified → rewarded` (or `rejected`), and read
 * a referrer's stats. Bond a concrete provider such as
 * `@molecule/api-referral-database` with `setProvider()`. Every bond enforces
 * the fraud rules: no self-referral, one referral per new user, and no use of
 * an inactive, expired or used-up code.
 *
 * @example
 * ```typescript
 * import {
 *   attributeReferralSignup,
 *   createReferralCode,
 *   getReferralStats,
 *   setProvider,
 * } from '@molecule/api-referral'
 * import { provider } from '@molecule/api-referral-database'
 *
 * setProvider(provider)
 *
 * const mine = await createReferralCode({ userId: 'user-1' })
 * await attributeReferralSignup({ code: mine.code, refereeId: 'user-2' })
 * const stats = await getReferralStats('user-1')
 * console.log(mine.code, stats)
 * ```
 *
 * @example
 * ```typescript
 * // Full invite, signup attribution, qualification, and reward payout workflow:
 * import {
 *   attributeReferralSignup,
 *   createReferralCode,
 *   getReferralAttribution,
 *   getReferralStats,
 *   isReferralError,
 *   listReferralCodes,
 *   markReferralQualified,
 *   markReferralRewarded,
 *   setProvider,
 * } from '@molecule/api-referral'
 * import { provider } from '@molecule/api-referral-database'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // "Invite friends" page: show the signed-in user's code, creating one the first time.
 * const [existing] = await listReferralCodes(userId)
 * const mine = existing ?? (await createReferralCode({ userId }))
 * // share `https://example.com/signup?ref=${mine.code}`
 *
 * // Signup handler, AFTER the account exists. The referee id is the new
 * // account's id; the referrer comes from the code. Never fail the signup
 * // because the code was bad.
 * if (req.body.referralCode) {
 *   try {
 *     await attributeReferralSignup({ code: req.body.referralCode, refereeId: newUser.id })
 *   } catch (error) {
 *     if (!isReferralError(error)) throw error
 *     // error.message is safe to show ("This referral code has expired.").
 *   }
 * }
 *
 * // When the referee does what earns the reward (e.g. their first paid order):
 * const referral = await getReferralAttribution(order.userId)
 * if (referral?.status === 'pending') {
 *   await markReferralQualified(referral.id, { amountCents: 1000, currency: 'USD' })
 * }
 *
 * // Payout job: claim first, pay after. A second claim throws invalid_transition.
 * const claimed = await markReferralRewarded(job.attributionId)
 * await creditAccount(claimed.referrerId, claimed.rewardAmountCents ?? 0)
 *
 * // Dashboard.
 * const stats = await getReferralStats(userId)
 * ```
 *
 * @remarks
 * - **Ids come from the server, never the request.** `userId` for
 *   `createReferralCode` / `listReferralCodes` / `getReferralStats` is the
 *   signed-in user's id; `refereeId` is the id of the account the signup
 *   just created. The referrer is always the code's owner. A route that
 *   takes any of these ids from the body or query lets one user act as another.
 * - **Attribute after the account exists, and don't fail the signup on a
 *   bad code.** `attributeSignup()` throws `ReferralError` for an unknown
 *   (404), inactive / expired / used-up (410), self-owned (`self_referral`,
 *   400) or second (`already_attributed`, 409) referral. Catch it with
 *   `isReferralError(error)`, keep the new account, and show `error.message`
 *   if you like. Check a code before signup with `getReferralCode()` +
 *   `isReferralCodeUsable()`; attribution re-checks it atomically.
 * - **Each status change happens once.** `markQualified()` only moves
 *   `pending`, `markRewarded()` only `qualified`, `markRejected()` only
 *   `pending` or `qualified`; anything else throws `invalid_transition` (409),
 *   and of two concurrent calls only one succeeds. So pay out AFTER
 *   `markRewarded()` resolves (or inside the same `withTransaction()` from
 *   `@molecule/api-database` as the credit), never before: then a retried
 *   or doubled job cannot pay twice. Treat `invalid_transition` as "already done".
 * - **Codes ignore case.** Codes are stored upper case (4 to 32 letters,
 *   digits, `_`, `-`); `getCode(' alice-2026 ')` finds `ALICE-2026`. Generated
 *   codes avoid look-alike characters (no `0`, `O`, `1`, `I`), so a code read
 *   aloud or copied by hand still works.
 * - **Admin vs. user reads.** `getCode()` returns any code, including
 *   inactive, expired and used-up ones; scope admin views yourself.
 *   `getStats()` excludes `rejected` referrals and sums `rewardAmountCents`
 *   of `rewarded` ones only, adding amounts as-is: use one reward currency.
 * - **Errors are tagged.** `ReferralError` carries `code`, `statusCode` and
 *   `errorKey` (`referral.error.<code>`); `respondError()` from
 *   `@molecule/api-resource` passes the status through.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
