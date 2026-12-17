/**
 * External authentication provider using Auth0 — server-side verification of
 * the tokens an imported app's Auth0 login already issues. Zero dependencies:
 * RS256 signatures are checked with `node:crypto` against the tenant's public
 * signing keys (JWKS), fetched with the runtime's global `fetch`.
 *
 * Implements the `@molecule/api-external-auth` contract: the exported
 * `provider` verifies a user's Auth0 JWT (signature, issuer
 * `https://<AUTH0_DOMAIN>/`, audience, expiry, not-before) and resolves
 * `{ userId, email }`, or `null` for a token that is not valid. Two tiers:
 *
 * - **No-secret tier** (works with `AUTH0_DOMAIN` alone): token verification
 *   via `provider.verifyUserToken()`, and `verifyAuth0Token()` for the full
 *   claims (`permissions`, `scope`, custom claims). The signing keys are
 *   PUBLIC — no secret required.
 * - **Connected tier**: once the user supplies `AUTH0_CLIENT_ID` and
 *   `AUTH0_CLIENT_SECRET` (a Machine to Machine application authorized for
 *   the Auth0 Management API), `getManagementClient()` reads and updates
 *   users. Gate every admin path with `hasManagementApi()`.
 *
 * Three things decide whether verification works at all:
 *
 * - **The frontend must send a JWT.** Auth0 issues a JWT access token only
 *   when the login requests an API `audience` (the API's Identifier). Without
 *   one the access token is an opaque string and verifies as `null` — pass
 *   `audience` in the frontend's Auth0 config, or send the ID token instead.
 * - **`userId` is the Auth0 user id** (`auth0|…`, `google-oauth2|…`) — key
 *   server-side records on it. `email` is set ONLY when the token carries
 *   `email` with `email_verified: true`; access tokens carry neither unless a
 *   post-login Action adds them, so treat `email` as optional and never look
 *   a user up by it.
 * - **Set `AUTH0_AUDIENCE` in production.** While it is unset the `aud` claim
 *   is not checked, so a token the tenant issued for any other API or
 *   application verifies too.
 *
 * Settings come from `configureAuth0()` or, read on every call, from env:
 * `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`,
 * `AUTH0_BASE_URL`. `resetAuth0()` clears the caches + settings (test hook).
 *
 * @example
 * ```ts
 * import { setProvider, verifyUserToken } from '@molecule/api-external-auth'
 * import { provider } from '@molecule/api-external-auth-auth0'
 *
 * // bonds.ts — wire the provider once at startup:
 * setProvider(provider)
 *
 * // In a server route — verify the token the frontend already sends:
 * const authorization = 'Bearer eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9.e30.c2ln'
 * const user = await verifyUserToken(authorization.replace(/^Bearer /, ''))
 * if (user) {
 *   console.log(user.userId, user.email)
 * } else {
 *   console.log('Invalid or expired session: answer 401.')
 * }
 * ```
 *
 * @example
 * ```ts
 * import { verifyAuth0Token } from '@molecule/api-external-auth-auth0'
 *
 * // Need RBAC permissions, scopes or custom claims? Read the verified claims:
 * const claims = await verifyAuth0Token('eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9.e30.c2ln')
 * const canPublish = claims?.permissions?.includes('publish:posts') ?? false
 * console.log(claims?.sub, canPublish)
 * ```
 *
 * @example
 * ```ts
 * import { getManagementClient, hasManagementApi } from '@molecule/api-external-auth-auth0'
 *
 * // The Management API needs AUTH0_CLIENT_ID + AUTH0_CLIENT_SECRET — ALWAYS gate on hasManagementApi():
 * if (hasManagementApi()) {
 *   const auth0 = getManagementClient()
 *   const profile = await auth0.getUser('auth0|6553da60a54af58e29493993')
 *   console.log(profile?.email, profile?.emailVerified)
 *   await auth0.request(`/users/${encodeURIComponent('auth0|6553da60a54af58e29493993')}`, {
 *     method: 'PATCH',
 *     body: { app_metadata: { plan: 'pro' } },
 *   })
 * } else {
 *   console.log('Ask the user to connect AUTH0_CLIENT_ID and AUTH0_CLIENT_SECRET.')
 * }
 * ```
 *
 * @remarks
 * - **`verifyUserToken()` THROWS in two cases, and neither is a bad token:**
 *   `AUTH0_DOMAIN` is missing (a tagged config error → clean 503 naming the
 *   variable), or the signing keys have to be fetched and Auth0 cannot be
 *   reached or answers with an error (`Auth0ApiError` → 500). Let both
 *   propagate. Answering 401 instead would log every user out during an
 *   outage. Every bad token — empty, malformed, expired, wrong issuer or
 *   audience, bad signature — resolves `null`.
 * - **RS256 only.** The API's Signing Algorithm (Auth0 → Applications → APIs →
 *   Settings) must be RS256, the default. HS256 and PS256 tokens verify as
 *   `null`, as does any token whose header picks another algorithm.
 * - **Machine tokens are not users.** `provider.verifyUserToken()` resolves
 *   `null` for a client-credentials token (subject `<client id>@clients`),
 *   even when it is validly signed for your audience. `verifyAuth0Token()`
 *   returns the claims of user AND machine tokens.
 * - **Signing keys are cached** for 10 minutes (`AUTH0_JWKS_CACHE_TTL_MS`). A
 *   token naming a key id the cache lacks triggers one refetch, at most every
 *   30 seconds (`AUTH0_JWKS_REFETCH_COOLDOWN_MS`), so rotated keys are picked
 *   up without a restart.
 * - **Custom domains:** set `AUTH0_DOMAIN` to the domain the frontend logs in
 *   through — tokens are issued as `https://<that domain>/` and any other
 *   issuer is rejected. For the Management API, also call
 *   `configureAuth0({ managementAudience: 'https://<tenant>.<region>.auth0.com/api/v2/' })`:
 *   Auth0 requires the default tenant domain as that audience.
 * - **`AUTH0_BASE_URL` changes only where requests are sent** (a credential
 *   broker or proxy in front of Auth0). The expected issuer stays
 *   `https://<AUTH0_DOMAIN>/`, and `AUTH0_DOMAIN` is still required.
 * - **The Management API credentials are NOT provisioned by default.** Check
 *   `hasManagementApi()` and degrade gracefully or ask the user to connect
 *   them. The Machine to Machine application also needs each permission it
 *   uses (`read:users` for `getUser()`), granted under Auth0 → Applications →
 *   APIs → Auth0 Management API → Machine to Machine Applications. The token
 *   is cached until a minute before it expires.
 * - **`request()` paths are relative to `/api/v2`** and must be plain paths:
 *   wrap ids in `encodeURIComponent()` (user ids contain `|`) and pass query
 *   parameters in `query`. A path that would leave `/api/v2` throws.
 * - **API errors surface as `Auth0ApiError`** carrying `status` (HTTP),
 *   `code` (Auth0's error code — `access_denied`, `insufficient_scope`,
 *   `too_many_requests`, …) and `body`. They are deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500
 *   instead of echoing Auth0's status to the caller.
 * - This package is SERVER-ONLY. It throws immediately if bundled into
 *   browser/client code — import it only from server code, and never polyfill
 *   `Buffer`/`process` to silence the guard.
 *
 * @see https://auth0.com/docs/secure/tokens/access-tokens/validate-access-tokens
 * @see https://auth0.com/docs/api/management/v2
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
export * from './verify.js'
