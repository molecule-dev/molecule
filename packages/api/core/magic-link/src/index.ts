/**
 * Passwordless magic-link sign-in core interface for molecule.dev.
 *
 * Defines the standard interface for magic-link providers: issue a
 * single-use, short-lived sign-in token for an email address, verify and
 * consume it exactly once, revoke a user's outstanding links, and prune
 * expired ones. Bond a concrete provider such as
 * `@molecule/api-magic-link-default` with `setProvider()`. The shared rules
 * every bond applies are exported here too (`normalizeMagicLinkEmail`,
 * `validateMagicLinkRedirect`, `resolveMagicLinkTtl`).
 *
 * @example
 * ```typescript
 * import { findOne } from '@molecule/api-database'
 * import { sendMail } from '@molecule/api-emails'
 * import { issueMagicLink, setProvider, verifyAndConsumeMagicLink } from '@molecule/api-magic-link'
 * import { provider } from '@molecule/api-magic-link-default'
 * import { issueSession } from '@molecule/api-resource-user'
 *
 * setProvider(provider)
 *
 * const issued = await issueMagicLink({ email: req.body.email, redirectTo: req.body.redirectTo })
 * await sendMail({ to: issued.email, subject: 'Sign in', text: `${APP_ORIGIN}/auth/magic-link#token=${issued.token}` })
 *
 * // Verified POST exchange (never GET) -> real device-bound session:
 * const v = await verifyAndConsumeMagicLink(req.body.token)
 * if (v.valid) {
 *   const user = await findOne<{ id: string }>('users', [{ field: 'email', operator: '=', value: v.email }])
 *   if (user) await issueSession(user.id, { req, res })
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Verified POST exchange to `issueSession`:** consume tokens only via `POST` (never `GET`,
 *   which mail scanners burn; pass `#token=` in URL fragment). On `valid: true`, resolve the user
 *   by `result.email`/`result.userId` and call `issueSession(user.id, { req, res })` from `@molecule/api-resource-user`.
 * - **Atomic single use & uniform `202` issue:** at most one concurrent verify gets `valid: true`;
 *   others get `{ valid: false, reason }` (`'used' | 'expired' | 'invalid'`). Return uniform `202`
 *   from issue routes, rate-limit, and never expose `issued.token`.
 * - **Safe inputs, redirects, and TTL:** pick only `email`/`redirectTo` from `req.body` (set
 *   `userId` server-side); default TTL 900 s (max 3600 s); redirects allow only same-origin
 *   single-`/` paths (`isSafeMagicLinkRedirect()`). Bad input throws `MagicLinkError` (`400`).
 *
 * ### Notes
 *
 * - **The token travels only in the email.** `issueMagicLink()` returns it
 *   as a non-enumerable property, so `res.json(issued)` and
 *   `console.log(issued)` leave it out; read `issued.token` only to build the
 *   link. Returning it to the requester would let anyone sign in as any
 *   address.
 * - **Verify on POST, never on the GET the email link opens.** Mail scanners
 *   (Outlook Safe Links, corporate gateways) fetch every link in an email,
 *   and a GET that consumes the token signs the scanner in and leaves the
 *   user with `reason: 'used'`. Link to a page (`/auth/magic-link#token=...`;
 *   a `#` fragment also keeps the token out of server logs and `Referer`
 *   headers) whose script POSTs the token to your verify route.
 * - **Sign in only the identity in the verify result** (`result.email`, or
 *   `result.userId` when you passed one to `issue()`), never an email or id
 *   from the request body. `result.email` is trimmed and lowercased: look
 *   users up by the lowercased address, then call `issueSession(user.id, { req, res })`
 *   from `@molecule/api-resource-user` so the session binds to an active device row
 *   and applies the mount's cookie/header auth policy.
 * - **Never pass the request body to `issue()`.** Pick `email` (and
 *   `redirectTo`) from it; set `userId` only from your own lookup of that
 *   email. `issueMagicLink(req.body)` would let a requester attach any
 *   `userId` to a link sent to their own inbox and sign in as that user.
 * - **Answer the issue route the same way for every address** (a `202`
 *   whether or not an account exists) so it cannot be used to discover
 *   accounts, and rate-limit it per IP and per address.
 * - **Redirect only to `result.redirectTo`** (or `/`). Bonds accept only a
 *   same-origin path starting with a single `/`, and the delegate drops any
 *   other value; use `isSafeMagicLinkRedirect()` for any other path you
 *   redirect to.
 * - **Single use is atomic.** Of any number of concurrent or repeated verify
 *   calls with one token, exactly one gets `valid: true`; the rest get
 *   `reason: 'used'` until the link expires and `pruneExpiredMagicLinks()`
 *   deletes it (then `invalid`). Treat every `valid: false` the same way in
 *   the UI: "request a new link".
 * - **Lifetimes** default to 15 minutes; `ttlSeconds` above 3600 is capped
 *   to 1 hour. A non-integer or non-positive `ttlSeconds` throws.
 * - **Errors are tagged.** Bad input throws `MagicLinkError` with `code`
 *   (`invalid_email`, `invalid_redirect`, `invalid_ttl`, `invalid_input`),
 *   `statusCode` 400 and `errorKey` (`magicLink.error.<code>`);
 *   `respondError()` from `@molecule/api-resource` passes that status
 *   through. A bad token never throws: it returns `valid: false`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
