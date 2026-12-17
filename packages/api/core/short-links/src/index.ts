/**
 * URL shortener core interface for molecule.dev.
 *
 * Defines the standard interface for short-link providers: create a short
 * code for a URL, resolve it for a redirect (counting the click), list, look
 * up, deactivate and delete links. Bond a concrete provider such as
 * `@molecule/api-short-links-database` with `setProvider()`. Every bond
 * validates input with the shared validators exported here
 * (`validateTargetUrl`, `validateShortLinkCode`), so only `http:` / `https:`
 * targets are ever stored.
 *
 * @example
 * ```typescript
 * import {
 *   createShortLink,
 *   deleteShortLink,
 *   getShortLink,
 *   listShortLinks,
 *   resolveShortLink,
 *   setProvider,
 * } from '@molecule/api-short-links'
 * import { provider } from '@molecule/api-short-links-database'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Create (random 7-character code), or pass `code` for a custom one.
 * const link = await createShortLink({
 *   targetUrl: 'https://example.com/spring-sale?utm_source=newsletter',
 *   title: 'Spring sale',
 *   createdBy: userId,
 * })
 *
 * // Public redirect route `GET /s/:code`: resolve counts the click.
 * const target = await resolveShortLink(req.params.code, {
 *   referrer: req.get('referer'),
 *   userAgent: req.get('user-agent'),
 * })
 * if (!target) return res.status(404).json({ error: 'Link not found.' })
 * res.redirect(302, target.targetUrl)
 *
 * // Owner-scoped list and delete.
 * const mine = await listShortLinks({ createdBy: userId, limit: 50 })
 * const existing = await getShortLink(req.params.code)
 * if (!existing || existing.createdBy !== userId) {
 *   return res.status(404).json({ error: 'Link not found.' })
 * }
 * await deleteShortLink(existing.code)
 * ```
 *
 * @remarks
 * - **Scope every management route by owner.** `getByCode`, `deactivate` and
 *   `delete` take only a code and act on ANY link. In a route that changes or
 *   shows one user's link, load it with `getShortLink(code)` and answer `404`
 *   unless `link.createdBy === <the signed-in user's id>` before you
 *   deactivate or delete it. Pass `createdBy` to `listShortLinks()` for "my
 *   links"; passing `createdBy: undefined` (a missing user id) throws instead
 *   of listing everyone's links.
 * - **Redirect to `link.targetUrl` exactly**, with a `302` (or `301`/`308`
 *   only for links that never change). It is the normalized URL the bond
 *   validated: always absolute `http:` / `https:`, never `javascript:` or
 *   `data:`. Never redirect to a URL taken from the request itself.
 * - **`resolve()` is the redirect path; `getByCode()` is the admin path.**
 *   `resolve()` returns `null` for an unknown, malformed, deactivated or
 *   expired code and counts the click atomically only when it returns a
 *   link. `getByCode()` never counts and also returns inactive and expired
 *   links, so a dashboard can show them.
 * - **Errors are tagged.** Providers throw `ShortLinkError` with `code`,
 *   `statusCode` (400 bad input, 404 unknown code, 409 custom code taken)
 *   and `errorKey` (`shortLinks.error.<code>`); `respondError()` from
 *   `@molecule/api-resource` passes that status through, or check
 *   `isShortLinkError(error, 'code_taken')` yourself. The message is safe to
 *   show to the user.
 * - **Custom codes** match `/^[A-Za-z0-9_-]{3,64}$/` and are case-sensitive;
 *   route words such as `api`, `admin` and `health`
 *   (`RESERVED_SHORT_LINK_CODES`) are refused in any letter case. Mount the
 *   redirect route under its own prefix (`/s/:code`) or after every other
 *   route so a code can never shadow an app route.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
