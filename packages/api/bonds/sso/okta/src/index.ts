/**
 * Okta enterprise SSO (OIDC) provider for molecule.dev.
 *
 * @see https://developer.okta.com/docs/guides/implement-grant-type/authcode/main/
 * @see https://developer.okta.com/docs/api/openapi/okta-oauth/oauth/tag/CustomAS/
 *
 * @example
 * ```typescript
 * import { randomBytes } from 'node:crypto'
 * import { setProvider } from '@molecule/api-sso'
 * import { createNonce, createPkcePair, exchangeCode, getAuthorizationUrl, provider } from '@molecule/api-sso-okta'
 *
 * setProvider(provider) // reads OKTA_DOMAIN / OKTA_CLIENT_ID / OKTA_CLIENT_SECRET
 *
 * const redirectUri = 'https://app.example.com/auth/sso/callback'
 * const state = randomBytes(32).toString('hex')
 * const nonce = createNonce()
 * const { codeVerifier, codeChallenge } = createPkcePair()
 * const authUrl = getAuthorizationUrl({ redirectUri, state, nonce, codeChallenge, organizationId: '00o123' })
 * const { profile } = await exchangeCode({ code: 'auth-code-from-callback', redirectUri, codeVerifier, nonce })
 * console.log(authUrl, profile.id)
 * ```
 *
 * @example
 * ```typescript
 * // Full Express start + callback flow with constant-time state verification:
 * import { randomBytes, timingSafeEqual } from 'node:crypto'
 *
 * import { setProvider } from '@molecule/api-sso'
 * import {
 *   createNonce,
 *   createPkcePair,
 *   exchangeCode,
 *   getAuthorizationUrl,
 *   OktaApiError,
 *   provider,
 * } from '@molecule/api-sso-okta'
 *
 * // Bond Okta once at startup (reads OKTA_DOMAIN / OKTA_CLIENT_ID / OKTA_CLIENT_SECRET on each call).
 * setProvider(provider)
 *
 * const REDIRECT_URI = 'https://app.example.com/auth/sso/callback'
 *
 * // Start: `tenant.oktaIdp` is the `idp` value the tenant's users carry — your Okta org ID
 * // (00o...) or the federated identity provider's ID (0oa...) — stored in YOUR database.
 * app.get('/auth/sso', async (req, res) => {
 *   const tenant = await findTenantBySlug(String(req.query.tenant ?? ''))
 *   if (!tenant?.oktaIdp) return res.status(404).end()
 *   const state = randomBytes(32).toString('hex')
 *   const nonce = createNonce()
 *   const { codeVerifier, codeChallenge } = createPkcePair()
 *   req.session.sso = { state, nonce, codeVerifier, tenantId: tenant.id, organizationId: tenant.oktaIdp }
 *   res.redirect(
 *     getAuthorizationUrl({
 *       redirectUri: REDIRECT_URI,
 *       state,
 *       nonce,
 *       codeChallenge,
 *       organizationId: tenant.oktaIdp,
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
 * // Callback: check `state`, exchange the code (same redirectUri, the stored verifier
 * // and nonce), then check the organization.
 * app.get('/auth/sso/callback', async (req, res) => {
 *   const pending = req.session.sso
 *   delete req.session.sso // single use
 *   if (!pending || !stateMatches(req.query.state, pending.state) || !req.query.code) {
 *     return res.redirect('/login?sso=failed')
 *   }
 *   try {
 *     const { profile } = await exchangeCode({
 *       code: String(req.query.code),
 *       redirectUri: REDIRECT_URI,
 *       codeVerifier: pending.codeVerifier,
 *       nonce: pending.nonce,
 *     })
 *     if (profile.organizationId !== pending.organizationId) {
 *       return res.status(403).json({ error: 'This account cannot sign in here.' })
 *     }
 *     // Find or create the user by profile.id within pending.tenantId, then start YOUR session.
 *     res.redirect('/')
 *   } catch (error) {
 *     if (error instanceof OktaApiError && error.code === 'invalid_grant') {
 *       return res.redirect('/login?sso=expired') // reused or expired code — start over
 *     }
 *     throw error
 *   }
 * })
 * ```
 * @remarks
 * - **Zero dependencies — talks to Okta with the runtime's global `fetch`
 *   and verifies ID tokens with `node:crypto`** (no Okta SDK, no JWT
 *   library). Every call uses `redirect: 'error'` and a 10 s timeout.
 * - **Configuration is lazy and env-driven**, read on EACH call, never at
 *   import time: `OKTA_DOMAIN` (the org's hostname only, e.g.
 *   `dev-123456.okta.com`; a scheme, path, port, query or credentials
 *   throws), `OKTA_CLIENT_ID`, `OKTA_CLIENT_SECRET`, and the optional
 *   `OKTA_AUTH_SERVER_ID` (default `default`; letters and digits) and
 *   `OKTA_BASE_URL`. A missing required value throws a tagged config-missing
 *   error (clean 503 / `config.notConfigured`) naming the variable.
 *   `getAuthorizationUrl()` needs only the domain and client ID.
 * - **Endpoints** are `<base>/oauth2/<OKTA_AUTH_SERVER_ID>/v1/authorize`,
 *   `/token`, `/keys` and `/userinfo`, where `<base>` is `OKTA_BASE_URL` or
 *   `https://<OKTA_DOMAIN>`. ID tokens are ALWAYS checked against the issuer
 *   `https://<OKTA_DOMAIN>/oauth2/<OKTA_AUTH_SERVER_ID>`, so `OKTA_BASE_URL`
 *   only changes where requests go (an Okta custom domain while the
 *   authorization server issues under the okta.com domain, or a local test
 *   double — plain `http` is accepted only for localhost). The Okta org
 *   authorization server (`/oauth2/v1/...`) is not supported: use a custom
 *   authorization server such as `default`.
 * - **Routing:** `OKTA_DOMAIN` fixes the Okta org. `connectionId` (an Okta
 *   Identity Provider ID, `0oa…`) is sent as Okta's `idp` parameter to go
 *   straight to that federated identity provider. `organizationId` is not
 *   sent (Okta's authorize endpoint has no such parameter) but satisfies the
 *   core's selector rule: pass the value you will compare with
 *   `profile.organizationId`. Okta cannot route by `domain`: a call with only
 *   `domain` throws a `TypeError` (Okta's own Identity Provider routing rules
 *   can route by the domain of `loginHint`).
 * - **The organization check uses the signed `idp` claim.**
 *   `profile.organizationId` and `profile.connectionId` are both the ID
 *   token's `idp`: the Okta org ID (`00o…`) for users who signed in with an
 *   Okta account, or the federated identity provider's ID (`0oa…`). Compare
 *   `profile.organizationId` with the tenant's stored value before creating a
 *   session, as `@molecule/api-sso` requires.
 * - **PKCE and `nonce`:** `createPkcePair()` and `createNonce()` make the
 *   values; send `codeChallenge` / `nonce` to `getAuthorizationUrl()` and
 *   pass `codeVerifier` / `nonce` to `exchangeCode()`. A wrong verifier makes
 *   Okta answer `invalid_grant`; a wrong `nonce` rejects the ID token; an ID
 *   token that carries a `nonce` when none was passed throws a `TypeError`
 *   (the stored nonce was forgotten). Call this package's `exchangeCode` (or
 *   `provider.exchangeCode`) to pass them with full types — the core's
 *   `exchangeCode()` forwards them too, but its parameter type lists only
 *   `code` and `redirectUri`.
 * - **`exchangeCode()` REQUIRES `redirectUri`**, identical to the one the
 *   sign-in started with (Okta's token endpoint checks it); without it the
 *   call throws a `TypeError` before contacting Okta. The client
 *   authenticates with HTTP Basic (`client_secret_basic`, Okta's default for
 *   Web apps).
 * - **ID-token verification** (`verifyIdToken()`, also exported): `alg` must
 *   be exactly `RS256` — `none`, `HS256` (alg confusion) and every other
 *   algorithm are refused before any key is fetched; a `crit` header is
 *   refused; the `kid` must name an RSA key of 2048+ bits in the JWKS (cached
 *   1 h; an unknown `kid` refetches at most once per 30 s, for key rotation);
 *   then the RSASSA-PKCS1-v1_5 SHA-256 signature, `iss`, `aud` (and `azp`),
 *   `exp`, `nbf`, `iat` (60 s clock tolerance), `sub`, `nonce` and
 *   `at_hash`. A failed check throws `OktaApiError` with
 *   `code: 'invalid_id_token'`.
 * - **Profile:** `/userinfo` is always read (Okta returns every user claim
 *   there; ID tokens can carry a subset) and its `sub` must equal the ID
 *   token's. `id` / `idpId` are the Okta user ID (`sub`); `email` (required:
 *   keep the `email` scope) is trimmed and lowercased; `firstName` /
 *   `lastName` come from `given_name` / `family_name`; `groups` appears when
 *   the authorization server sends a `groups` claim; `connectionType` is
 *   `'oidc'`; `rawAttributes` holds every ID-token and `/userinfo` claim.
 * - **No usable answer throws `OktaApiError`** — a non-2xx response, a
 *   network failure, a timeout, an unreadable body or a failed verification —
 *   carrying `status`, `code` and `body` (tokens redacted), after reporting
 *   it through `trackBondFailure` (never with the code, a token or the
 *   profile). Okta's `invalid_grant` (expired, reused or foreign code, PKCE
 *   mismatch) is thrown without a report: it is the user's stale callback,
 *   not a fault. The error is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500.
 * - `listConnections()` / `getConnection()` are not implemented: Okta's
 *   Identity Providers API needs an admin API token, not the app's client
 *   credentials.
 *
 * @module
 */

export * from './browser-guard.js'
export type { OktaConfig, OktaOperation } from './client.js'
export {
  OKTA_DEFAULT_AUTH_SERVER_ID,
  OKTA_TIMEOUT_MS,
  OktaApiError,
  resolveOktaConfig,
} from './client.js'
export * from './id-token.js'
export {
  clearOktaJwksCache,
  OKTA_JWKS_CACHE_TTL_MS,
  OKTA_JWKS_REFRESH_COOLDOWN_MS,
} from './jwks.js'
export * from './normalize.js'
export * from './pkce.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
