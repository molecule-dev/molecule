/**
 * Email address verification interface for molecule.dev.
 *
 * Issues single-use, expiring verification tokens for two flows — confirming
 * the address a user signed up with (`'signup'`) and confirming the NEW
 * address before an email change takes effect (`'email_change'`) — and
 * verifies them atomically. Bond a provider such as
 * `@molecule/api-email-verification-default` with `setProvider()` at startup.
 *
 * @example
 * ```typescript
 * import { sendMail } from '@molecule/api-emails'
 * import { issueEmailVerification, verifyEmail } from '@molecule/api-email-verification'
 *
 * // 1. Issue a verification token and email it in a URL fragment (never in API responses).
 * const { token } = await issueEmailVerification({ userId: 'u1', email: 'ada@example.com' })
 * const link = `${process.env.APP_ORIGIN}/verify-email#token=${encodeURIComponent(token)}`
 * await sendMail({ from: 'no-reply@example.com', to: 'ada@example.com', subject: 'Confirm email', text: link })
 *
 * // 2. Consume the token via POST (never GET) and check result.email before updating the user.
 * const result = await verifyEmail(token)
 * if (result.valid && result.purpose === 'signup') {
 *   console.log('Verified', result.userId, result.email)
 * }
 * ```
 *
 * @example
 * ```typescript
 * // Full Express signup + email-change verification router:
 * import { Router } from 'express'
 * import { sendMail } from '@molecule/api-emails'
 * import {
 *   issueEmailVerification,
 *   revokeEmailVerifications,
 *   verifyEmail,
 * } from '@molecule/api-email-verification'
 *
 * const router = Router()
 *
 * // Signup (or "resend verification email"): issue, then email the link.
 * async function sendVerificationLink(user: { id: string; email: string }) {
 *   const { token } = await issueEmailVerification({ userId: user.id, email: user.email })
 *   const link = `${process.env.APP_ORIGIN}/verify-email#token=${encodeURIComponent(token)}`
 *   await sendMail({ from: 'no-reply@example.com', to: user.email, subject: 'Confirm your email', text: link })
 * }
 *
 * // Email change: verify the NEW address before switching to it.
 * router.post('/me/email', async (req, res) => {
 *   const { token } = await issueEmailVerification({
 *     userId: req.user.id,
 *     email: req.body.newEmail,
 *     purpose: 'email_change',
 *   })
 *   const link = `${process.env.APP_ORIGIN}/verify-email#token=${encodeURIComponent(token)}`
 *   await sendMail({ from: 'no-reply@example.com', to: req.body.newEmail, subject: 'Confirm your new email', text: link })
 *   res.status(202).json({ ok: true }) // never put `token` in the response
 * })
 *
 * // The /verify-email page POSTs the token here (never consume on GET).
 * router.post('/verify-email', async (req, res) => {
 *   const result = await verifyEmail(String(req.body.token ?? ''))
 *   if (!result.valid) return res.status(400).json({ error: result.reason })
 *   const user = await findUserById(result.userId)
 *   if (result.purpose === 'signup') {
 *     if (user.email !== result.email) return res.status(400).json({ error: 'superseded' })
 *     await markEmailVerified(user.id)
 *   } else {
 *     if (await emailBelongsToAnotherUser(result.email, user.id)) return res.status(409).end()
 *     await setVerifiedEmail(user.id, result.email) // then notify the OLD address
 *     await revokeEmailVerifications(user.id, 'signup')
 *   }
 *   res.json({ verified: true })
 * })
 * ```
 *
 * @remarks
 * - **The token is a bearer secret.** Put it only in the emailed link — a URL
 *   fragment (`#token=`) keeps it out of server logs and `Referer` headers —
 *   and never in an API response, a log line, or your own tables. Providers
 *   store only a hash, so a lost token is re-issued, never re-read.
 * - **Consume on POST, not GET.** Mail security scanners and link previewers
 *   fetch every GET link in a message; a GET that consumed the token would
 *   burn it before the user clicks. Let the link open a page that POSTs the
 *   token.
 * - **A valid result is consumed.** `verifyEmail()` returns `valid: true` to
 *   exactly one caller per token; a second click reports `'used'`.
 * - **Check `result.email` against what you expect.** For `'signup'`, mark the
 *   user verified only if their current address still equals `result.email`;
 *   for `'email_change'`, re-check that no other account took the address
 *   before switching, then tell the old address about the change.
 * - **Issuing supersedes.** A new token for the same user and purpose makes
 *   every earlier unused one report `'superseded'`, so a stale link (an old
 *   typo address, an earlier email change) can never be replayed.
 * - **Rate-limit issuing** per user and per address (e.g. with
 *   `@molecule/api-rate-limit`): every call sends an email.
 * - **Revoke on account deletion** with `revokeEmailVerifications(userId)`,
 *   and schedule `pruneExpiredEmailVerifications()` so expired rows are deleted.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './guards.js'
export * from './provider.js'
export * from './types.js'
