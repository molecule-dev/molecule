/**
 * Audited admin impersonation ("log in as user") core interface for molecule.dev.
 *
 * Lets a support agent or administrator act as another user for a short,
 * justified, revocable session that is recorded in the audit trail. Bond a
 * concrete provider such as `@molecule/api-impersonation-default` with
 * `setProvider()` at startup, then call the functions below from server
 * routes and middleware.
 *
 * @example
 * ```typescript
 * import {
 *   endImpersonation,
 *   setProvider,
 *   startImpersonation,
 *   verifyImpersonation,
 * } from '@molecule/api-impersonation'
 * import { provider } from '@molecule/api-impersonation-default'
 *
 * setProvider(provider)
 *
 * const { session, token } = await startImpersonation({
 *   actorId: 'admin-1',
 *   actorRoles: ['admin'],
 *   targetUserId: 'user-42',
 *   targetRoles: ['member'],
 *   reason: 'Support ticket #104',
 * })
 * const active = await verifyImpersonation(token)
 * if (active) await endImpersonation(session.id, active.actorId)
 * ```
 *
 * @example
 * ```typescript
 * // Full Express cookie middleware and admin routes:
 * import { Router } from 'express'
 * import {
 *   endImpersonation,
 *   isImpersonationError,
 *   setProvider,
 *   startImpersonation,
 *   verifyImpersonation,
 * } from '@molecule/api-impersonation'
 * import { provider } from '@molecule/api-impersonation-default'
 *
 * setProvider(provider) // once, at startup
 * const router = Router()
 * const COOKIE = 'impersonation'
 * const cookieOptions = { httpOnly: true, secure: true, sameSite: 'strict' as const, path: '/' }
 *
 * // 1. Start: an admin-only route. `req.user` = the REAL signed-in user from YOUR auth
 * //    session; `users` = YOUR user store. Roles come from the store, never the body.
 * router.post('/admin/impersonations', requireAdmin, async (req, res) => {
 *   const target = await users.findById(String(req.body.targetUserId ?? ''))
 *   if (!target) return res.status(404).json({ error: 'User not found.' })
 *   try {
 *     const { session, token } = await startImpersonation({
 *       actorId: req.user.id,
 *       actorRoles: req.user.roles,
 *       targetUserId: target.id,
 *       targetRoles: target.roles,
 *       reason: String(req.body.reason ?? ''),
 *       ipAddress: req.ip,
 *       userAgent: req.get('user-agent'),
 *       currentImpersonationSessionId: req.impersonation?.id, // refuses nesting
 *     })
 *     res.cookie(COOKIE, token, { ...cookieOptions, expires: new Date(session.expiresAt) })
 *     res.status(201).json({ session }) // never send or log the token anywhere else
 *   } catch (error) {
 *     if (isImpersonationError(error)) {
 *       return res.status(error.httpStatus).json({ error: error.code })
 *     }
 *     throw error
 *   }
 * })
 *
 * // 2. Every request: run AFTER your auth middleware and BEFORE any route that reads req.user.
 * router.use(async (req, res, next) => {
 *   const token = req.cookies?.[COOKIE]
 *   if (!token || !req.user) return next()
 *   const session = await verifyImpersonation(token)
 *   // Bind the token to the actor's own login: a copied cookie alone is not enough.
 *   if (!session || session.actorId !== req.user.id) {
 *     res.clearCookie(COOKIE, cookieOptions)
 *     return next()
 *   }
 *   req.impersonation = session // { id, actorId, targetUserId, expiresAt, … }
 *   req.impersonator = req.user
 *   req.user = await users.findById(session.targetUserId)
 *   next()
 * })
 *
 * // 3. End: always available while impersonating (the UI banner's "Stop" button).
 * router.delete('/impersonation', async (req, res) => {
 *   if (req.impersonation) {
 *     await endImpersonation(req.impersonation.id, req.impersonator.id)
 *   }
 *   res.clearCookie(COOKIE, cookieOptions)
 *   res.status(204).end()
 * })
 * ```
 *
 * @remarks
 * - **Authorize before you start.** Mount the start route behind your admin /
 *   support permission check and pass `actorRoles` and `targetRoles` from your
 *   user store. Providers refuse privileged targets and unauthorized actors as
 *   a second line of defense, not the first.
 * - **Pass `currentImpersonationSessionId` on every start call** so a session can
 *   never be started from inside another one.
 * - **The token is a bearer credential.** It is returned once and stored only as
 *   a hash. Keep it in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie that
 *   expires with the session; never put it in a URL, `localStorage`, a log line
 *   or an audit record.
 * - **Verify on every request, then check `session.actorId` matches the real
 *   signed-in user** before swapping `req.user` to the target. Expired or ended
 *   sessions verify as `null`.
 * - **Keep the actor visible.** Record writes made while impersonating against
 *   the actor (`req.impersonator`) as well as the target, and refuse account-
 *   critical actions under impersonation: password, email, MFA and passkey
 *   changes, account deletion, payments, and starting another impersonation.
 * - **Errors are typed.** Providers throw `ImpersonationError` with a `code`
 *   (`reason_required`, `self_impersonation`, `protected_target`, …) and an
 *   `httpStatus`; map the code to your own `t()` copy in the UI.
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
 * - [ ] An admin opens a regular user, enters a reason and starts
 *   impersonation: the app now shows THAT user's data, and a persistent
 *   banner names the impersonated user with a working "Stop" control.
 * - [ ] Starting with an empty or whitespace-only reason is refused with a
 *   visible error, and no session starts.
 * - [ ] Trying to impersonate yourself, an admin, or an owner is refused with
 *   a visible error.
 * - [ ] A regular (non-admin) user has no impersonation control, and calling
 *   the start endpoint directly returns 403.
 * - [ ] While impersonating, starting another impersonation is refused.
 * - [ ] "Stop" ends the session: the admin is back to their own account, and
 *   reloading or replaying the old cookie does not resume the impersonation.
 * - [ ] After the session's time runs out, the next request is the admin's own
 *   account again, without a manual stop.
 * - [ ] The audit trail shows a start entry with the actor, the target and the
 *   reason, and an end (or expire) entry for the same session; no entry
 *   contains the token.
 * - [ ] While impersonating, changing the password/email or deleting the
 *   account is refused.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
