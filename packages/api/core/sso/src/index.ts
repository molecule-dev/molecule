/**
 * Enterprise SSO (SAML / OIDC) core interface for molecule.dev.
 *
 * Lets the users of your business customers sign in through their own
 * organization's identity provider (Okta, Microsoft Entra ID, Google
 * Workspace, OneLogin, ADFS, any SAML 2.0 or OIDC IdP) via an SSO broker.
 * The flow is a redirect: `getAuthorizationUrl()` builds the URL that sends
 * the browser to the identity provider, and on your callback route
 * `exchangeCode()` turns the returned `code` into a normalized `SsoProfile`.
 * Bond a concrete provider such as `@molecule/api-sso-workos` with
 * `setProvider()`.
 *
 * @example
 * ```typescript
 * import { randomBytes } from 'node:crypto'
 * import { exchangeCode, getAuthorizationUrl, setProvider } from '@molecule/api-sso'
 * import { provider } from '@molecule/api-sso-workos'
 *
 * setProvider(provider)
 *
 * const state = randomBytes(32).toString('hex')
 * const url = getAuthorizationUrl({
 *   redirectUri: 'https://app.example.com/auth/sso/callback',
 *   state,
 *   organizationId: 'org_123',
 * })
 * // Persist state and organizationId in the session, verify both on callback, then exchange:
 * const { profile } = await exchangeCode({ code: 'auth-code-from-callback' })
 * console.log(url, profile.id, profile.email)
 * ```
 *
 * @example
 * ```typescript
 * // Full Express start + callback routes with constant-time state and org checks:
 * import { randomBytes, timingSafeEqual } from 'node:crypto'
 *
 * import { exchangeCode, getAuthorizationUrl, setProvider } from '@molecule/api-sso'
 * import { provider } from '@molecule/api-sso-workos'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // 1. Start: GET /auth/sso?tenant=acme — look the tenant up in YOUR database.
 * app.get('/auth/sso', async (req, res) => {
 *   const tenant = await findTenantBySlug(String(req.query.tenant ?? ''))
 *   if (!tenant?.ssoOrganizationId) {
 *     return res.status(404).json({ error: 'Single sign-on is not set up for this workspace.' })
 *   }
 *   const state = randomBytes(32).toString('hex')
 *   req.session.sso = { state, tenantId: tenant.id, organizationId: tenant.ssoOrganizationId }
 *   res.redirect(
 *     getAuthorizationUrl({
 *       redirectUri: 'https://app.example.com/auth/sso/callback',
 *       state,
 *       organizationId: tenant.ssoOrganizationId,
 *     }),
 *   )
 * })
 *
 * // 2. Finish: GET /auth/sso/callback?code=…&state=…
 * app.get('/auth/sso/callback', async (req, res) => {
 *   const { code, state, error } = req.query as Record<string, string | undefined>
 *   const pending = req.session.sso
 *   delete req.session.sso // single use
 *   if (error || !code) return res.redirect('/login?sso=cancelled')
 *   const given = Buffer.from(state ?? '')
 *   const expected = Buffer.from(pending?.state ?? '')
 *   if (
 *     !pending ||
 *     expected.length === 0 ||
 *     given.length !== expected.length ||
 *     !timingSafeEqual(given, expected)
 *   ) {
 *     return res.status(400).json({ error: 'Sign-in expired. Please try again.' })
 *   }
 *
 *   const { profile } = await exchangeCode({ code })
 *   // The IdP of ANY organization on your SSO account can produce a profile —
 *   // accept only the organization this sign-in was started for.
 *   if (profile.organizationId !== pending.organizationId) {
 *     return res.status(403).json({ error: 'This account cannot sign in here.' })
 *   }
 *   // Link on the stable profile id, scoped to the tenant — never on email alone.
 *   const user = await findOrCreateSsoUser({
 *     tenantId: pending.tenantId,
 *     ssoProfileId: profile.id,
 *     email: profile.email,
 *   })
 *   await createSession(res, user) // your own session, not profile.accessToken
 *   res.redirect('/')
 * })
 * ```
 * @remarks
 * - **Check `state` on every callback.** Generate an unguessable `state` per
 *   sign-in, keep it server-side (session), compare it with the callback's
 *   `state` before calling `exchangeCode()`, and delete it after one use.
 *   `getAuthorizationUrl()` throws on an empty `state`.
 * - **Check `profile.organizationId` before creating a session.** Every
 *   organization connected to your SSO account can sign users in through the
 *   same callback; without comparing `profile.organizationId` with the
 *   organization the sign-in was started for, a user of organization B can
 *   sign in to organization A. Look the expected organization up from your
 *   own data (the tenant the user picked), never from the callback.
 * - **Never link accounts by email alone.** An identity provider can assert
 *   any email address. Key SSO users on `profile.id` (or `idpId` +
 *   `connectionId`) within `organizationId`, and attach an existing
 *   password account only when it belongs to that same organization.
 *   `profile.email` is trimmed and lowercased by the bond.
 * - **Route every sign-in.** Pass at least one of `organizationId`
 *   (preferred), `connectionId` or `domain`; bonds throw when none is set.
 *   `loginHint` only pre-fills the email field.
 * - **Codes are single-use and short-lived** (minutes). A reload of the
 *   callback page, a reused or expired code rejects; send the user back to
 *   the start of the flow. A callback with `error` instead of `code` means
 *   the user cancelled or the IdP refused — `exchangeCode()` throws a
 *   `TypeError` for an empty `code`.
 * - **`accessToken` is the SSO provider's token, not your session.** Create
 *   your own session after the checks above and never send it to the browser.
 * - `listConnections()` / `getConnection()` are optional on providers
 *   (`getProvider()?.listConnections?.(…)`); use them for admin screens or to
 *   find a tenant's connection, never as the trust check of a sign-in.
 * - Server-only: never import this package from browser code.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
