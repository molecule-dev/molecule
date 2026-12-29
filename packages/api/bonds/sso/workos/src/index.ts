/**
 * WorkOS enterprise SSO (SAML / OIDC) provider for molecule.dev.
 *
 * @see https://workos.com/docs/sso
 * @see https://workos.com/docs/reference/sso
 *
 * @example
 * ```typescript
 * import { randomBytes } from 'node:crypto'
 * import { exchangeCode, getAuthorizationUrl, setProvider } from '@molecule/api-sso'
 * import { provider } from '@molecule/api-sso-workos'
 *
 * setProvider(provider) // reads WORKOS_CLIENT_ID / WORKOS_API_KEY on each call
 *
 * const state = randomBytes(32).toString('hex')
 * const redirectUrl = getAuthorizationUrl({
 *   redirectUri: 'https://app.example.com/auth/sso/callback',
 *   state,
 *   organizationId: 'org_01EXAMPLE',
 * })
 * // Store state + organizationId in session, verify both on callback, then exchange:
 * const { profile } = await exchangeCode({ code: 'auth-code-from-callback' })
 * console.log(redirectUrl, profile.id, profile.organizationId)
 * ```
 *
 * @example
 * ```typescript
 * // Full Express SSO routes and webhook signature verification:
 * import { randomBytes, timingSafeEqual } from 'node:crypto'
 *
 * import express from 'express'
 *
 * import { exchangeCode, getAuthorizationUrl, setProvider } from '@molecule/api-sso'
 * import { provider, verifyWebhookSignature, WorkOSApiError } from '@molecule/api-sso-workos'
 *
 * // Bond WorkOS once at startup (reads WORKOS_CLIENT_ID / WORKOS_API_KEY on each call).
 * setProvider(provider)
 *
 * // Start: send the browser to the tenant's IdP. `tenant.workosOrganizationId` is the
 * // WorkOS org_… ID you stored for the tenant in YOUR database.
 * app.get('/auth/sso', async (req, res) => {
 *   const tenant = await findTenantBySlug(String(req.query.tenant ?? ''))
 *   if (!tenant?.workosOrganizationId) return res.status(404).end()
 *   const state = randomBytes(32).toString('hex')
 *   req.session.sso = { state, tenantId: tenant.id, organizationId: tenant.workosOrganizationId }
 *   res.redirect(
 *     getAuthorizationUrl({
 *       redirectUri: 'https://app.example.com/auth/sso/callback',
 *       state,
 *       organizationId: tenant.workosOrganizationId,
 *     }),
 *   )
 * })
 *
 * // Constant-time check of the callback's `state` against the stored one.
 * const stateMatches = (given: unknown, stored: string): boolean => {
 *   const a = Buffer.from(typeof given === 'string' ? given : '')
 *   const b = Buffer.from(stored)
 *   return b.length > 0 && a.length === b.length && timingSafeEqual(a, b)
 * }
 *
 * // Callback: check `state`, exchange the code, then check the organization.
 * app.get('/auth/sso/callback', async (req, res) => {
 *   const pending = req.session.sso
 *   delete req.session.sso
 *   if (!pending || !stateMatches(req.query.state, pending.state) || !req.query.code) {
 *     return res.redirect('/login?sso=failed')
 *   }
 *   try {
 *     const { profile } = await exchangeCode({ code: String(req.query.code) })
 *     if (profile.organizationId !== pending.organizationId) {
 *       return res.status(403).json({ error: 'This account cannot sign in here.' })
 *     }
 *     // Find or create the user by profile.id within pending.tenantId, then start YOUR session.
 *     res.redirect('/')
 *   } catch (error) {
 *     if (error instanceof WorkOSApiError && error.code === 'invalid_grant') {
 *       return res.redirect('/login?sso=expired') // reused or expired code — start over
 *     }
 *     throw error
 *   }
 * })
 *
 * // Webhooks: verify the RAW body before trusting or parsing it.
 * app.post('/webhooks/workos', express.raw({ type: 'application/json' }), (req, res) => {
 *   if (
 *     !verifyWebhookSignature({
 *       rawBody: req.body,
 *       signatureHeader: req.headers['workos-signature'],
 *     })
 *   ) {
 *     return res.status(401).end()
 *   }
 *   const event = JSON.parse(req.body.toString('utf8'))
 *   res.sendStatus(200) // answer fast; process `event` in the background
 * })
 * ```
 * @remarks
 * - **Zero dependencies — talks to the WorkOS REST API with the runtime's
 *   global `fetch` and `node:crypto`** (no WorkOS SDK). Every call uses
 *   `redirect: 'error'` and a 10 s timeout.
 * - **Configuration is lazy and env-driven.** `WORKOS_CLIENT_ID` and
 *   `WORKOS_API_KEY` (plus the optional `WORKOS_BASE_URL`,
 *   default `https://api.workos.com`) are read on EACH call, never at import
 *   time. A missing value throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming the variable. `getAuthorizationUrl()`
 *   needs only the client ID; the code exchange and connection reads also
 *   need the API key, which WorkOS takes as the `client_secret`. Use the
 *   client ID and API key of the SAME WorkOS environment (Staging or
 *   Production).
 * - **`getAuthorizationUrl()` builds `GET /sso/authorize`** with
 *   `client_id`, `redirect_uri`, `response_type=code`, `state` and the
 *   routing selectors you set (`organization`, `connection`, `domain`,
 *   `login_hint`). It throws a `TypeError` when `state` is empty,
 *   `redirectUri` is not an absolute http(s) URL, or no routing selector is
 *   set. Prefer `organizationId`: WorkOS deprecated `domain` routing. The
 *   `redirectUri` must be listed under Redirects in the WorkOS dashboard.
 * - **`exchangeCode()` calls `POST /sso/token`.** WorkOS answers an expired,
 *   reused or foreign code with HTTP 400 `invalid_grant`, thrown as
 *   `WorkOSApiError` with `code: 'invalid_grant'` (not reported to bond
 *   telemetry — it is the user's stale callback, not a fault): send the user
 *   back to the start of the sign-in. `redirectUri` is ignored (WorkOS's token
 *   endpoint does not take one).
 * - **Profile normalization:** `email` is trimmed and lowercased; `groups`
 *   and `rawAttributes` (WorkOS `raw_attributes`) are passed through when
 *   present; `idpId` is `''` if WorkOS omits it. `connectionType` is
 *   `'saml'` for every WorkOS type ending in `SAML` (`OktaSAML`,
 *   `GenericSAML`, `AzureSAML`, …) and `'oidc'` for everything else (the
 *   OIDC types and WorkOS's OAuth / `MagicLink` / `TestIdp` types).
 * - **IdP-initiated sign-ins** (the user opens your app from their IdP's
 *   dashboard) reach your callback WITHOUT your `state`. Refusing them, as
 *   the `@molecule/api-sso` example does, is the safe default: send those
 *   users to your sign-in page, which starts a normal flow.
 * - **`listConnections()` (`GET /connections`) returns EVERY match** by
 *   following WorkOS's `after` cursor (pages of 100) unless you pass `limit`.
 *   `getConnection()` (`GET /connections/{id}`) resolves `null` on 404.
 *   Connection states map `requires_type` → `'draft'` and `deleting` (or any
 *   unknown state) → `'inactive'`; domains become plain strings.
 * - **No usable answer throws `WorkOSApiError`** — a non-2xx response, a
 *   network failure, a timeout or an unreadable body — carrying `status`,
 *   `code` (WorkOS's `code` or OAuth `error`) and `body`, after reporting it
 *   through `trackBondFailure` (never with the code, token or profile). It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500.
 * - **Webhooks:** `verifyWebhookSignature()` checks `WorkOS-Signature:
 *   t=<ms>, v1=<hex>` — the HMAC-SHA256 of `${t}.${rawBody}` with
 *   `WORKOS_WEBHOOK_SECRET` — in constant time, then rejects a `t` more than
 *   `toleranceMs` (default 180 000 ms) from now. It returns `false` for any
 *   bad, missing or stale signature and throws only for server mistakes (no
 *   secret, a parsed body). Pass the RAW body: `express.json()` before the
 *   webhook route breaks every signature. WorkOS retries a delivery that does
 *   not get a 2xx (up to 6 times over 3 days) and does not guarantee order —
 *   answer 200 quickly and make processing idempotent. In tests, build a
 *   valid header with `createWebhookSignatureHeader()`.
 *
 * @module
 */

export * from './browser-guard.js'
export type { WorkOSOperation } from './client.js'
export { WORKOS_DEFAULT_BASE_URL, WORKOS_TIMEOUT_MS, WorkOSApiError } from './client.js'
export * from './normalize.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
