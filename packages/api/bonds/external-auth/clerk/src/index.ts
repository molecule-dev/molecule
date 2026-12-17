/**
 * External authentication provider using Clerk — first-class support for apps
 * imported into molecule.dev that were built on Clerk.
 *
 * Implements the `@molecule/api-external-auth` contract: the exported
 * `provider` verifies the Clerk session token the app's frontend already
 * sends, server-side, and returns `{ userId, email }` or `null`. Zero external
 * dependencies: the RS256 signature is checked against the instance's JWKS
 * with Node's built-in `node:crypto`, and Clerk is reached with the runtime's
 * global `fetch`. Two tiers:
 *
 * - **No-secret tier** (works out of the box): token verification needs only
 *   the PUBLIC publishable key (`CLERK_PUBLISHABLE_KEY` /
 *   `VITE_CLERK_PUBLISHABLE_KEY` / `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`), the
 *   same one the app's frontend ships. It names the instance's Frontend API,
 *   where the signing keys are fetched from. No secret required.
 * - **Connected tier**: once the user supplies `CLERK_SECRET_KEY`, the Clerk
 *   Backend API is available — `verifyUserToken()` also returns the user's
 *   email, and `getUser()`, `listUsers()`, `updateUserMetadata()`, `banUser()`,
 *   `unbanUser()`, `deleteUser()` and `clerkRequest()` work. Gate every such
 *   call with `hasSecretKey()`.
 *
 * `email` is `undefined` in the no-secret tier unless the instance adds an
 * `email` claim to its session token: Clerk's default session token carries
 * the user id only. Key server-side records on `userId` (`user_...`), never on
 * the email.
 *
 * Settings come from `configureClerk()` or, on each call, from env:
 * `CLERK_PUBLISHABLE_KEY` ?? `VITE_CLERK_PUBLISHABLE_KEY` ??
 * `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_JWKS_URL`,
 * `CLERK_BASE_URL`. `authorizedParties` (the origins allowed to mint tokens)
 * has no env variable: set it with `configureClerk()` in production.
 * `resetClerk()` clears cached keys, cached users and settings (test hook).
 *
 * @example
 * ```ts
 * import { setProvider, verifyUserToken } from '@molecule/api-external-auth'
 * import { configureClerk, provider } from '@molecule/api-external-auth-clerk'
 *
 * // bonds.ts — name the origins allowed to mint tokens, then wire the provider at startup:
 * configureClerk({ authorizedParties: ['https://app.example.com'] })
 * setProvider(provider)
 *
 * // In a server route — verify the token the frontend already sends
 * // (`Authorization: Bearer <token>`, from Clerk's `getToken()`):
 * const authorization = 'Bearer <the request header value>'
 * const user = await verifyUserToken(authorization.replace(/^Bearer /, ''))
 * if (user) {
 *   console.log(user.userId, user.email)
 * } else {
 *   console.log('Respond 401: invalid or expired session.')
 * }
 * ```
 *
 * @example
 * ```ts
 * import {
 *   getUser,
 *   hasSecretKey,
 *   updateUserMetadata,
 *   verifySessionToken,
 * } from '@molecule/api-external-auth-clerk'
 *
 * // The full verified session: session id, active Organization, custom claims.
 * const session = await verifySessionToken('<session token>')
 * if (session) {
 *   console.log(session.userId, session.sessionId, session.organizationId, session.claims)
 *
 *   // Backend API calls need the secret key — ALWAYS gate on hasSecretKey():
 *   if (hasSecretKey()) {
 *     const user = await getUser(session.userId)
 *     await updateUserMetadata(session.userId, { publicMetadata: { plan: 'pro' } })
 *     console.log(user?.email, user?.publicMetadata)
 *   } else {
 *     // Degrade: keep the data in the app's own database keyed on userId, or
 *     // ask the user to connect CLERK_SECRET_KEY in the Environment panel.
 *   }
 * }
 * ```
 *
 * @remarks
 * - The publishable key is PUBLIC (it ships in the browser bundle of every
 *   Clerk app) — `provider.verifyUserToken()` and `verifySessionToken()` need
 *   NO secret. Do not treat a missing secret key as "Clerk is unusable".
 * - `CLERK_SECRET_KEY` is NOT provisioned in molecule sandboxes. Check
 *   `hasSecretKey()` and degrade gracefully or ask the user to connect it in
 *   the Environment panel — never assume it exists. Without it every Backend
 *   API function throws a tagged config-missing error (503 /
 *   `config.notConfigured`) naming `CLERK_SECRET_KEY`.
 * - **A bad token is `null`, never a throw** — map it to a 401. What DOES
 *   throw: no publishable key, JWKS URL or secret key configured (503 /
 *   `config.notConfigured` naming `CLERK_PUBLISHABLE_KEY`), and a JWKS fetch
 *   that fails (`ClerkApiError`, or the `fetch` error for a network failure).
 * - **Clerk session tokens live 60 seconds.** The frontend must fetch a fresh
 *   one for EVERY request (`await getToken()` from `useAuth()` /
 *   `Clerk.session.getToken()`); a token stored in state or `localStorage` is
 *   expired a minute later and verifies as `null`. Same-origin requests can
 *   read it from the `__session` cookie instead of the `Authorization` header.
 * - **Set `authorizedParties` in production**:
 *   `configureClerk({ authorizedParties: ['https://app.example.com'] })`. With
 *   it, a token is accepted only when its `azp` claim (the origin that minted
 *   it) is listed, and a token WITHOUT `azp` is rejected too — which includes
 *   tokens minted by a request that sent no `Origin` header and tokens from
 *   Clerk's backend-only testing flow. Without it `azp` is not checked.
 * - **What is checked**: `alg` is `RS256`, the signature (key picked by `kid`
 *   from the JWKS), `exp`, `nbf`, `iat` (5 seconds of clock skew), `iss` (the
 *   instance's Frontend API URL, which the publishable key names), `sub` (must
 *   be a `user_...` id, so a machine token is not a user), `azp`, and `sts` (a `pending` session — the user has not yet
 *   joined a required Organization — is rejected unless
 *   `configureClerk({ acceptPendingSessions: true })`).
 * - **`iss` is not matched when only `CLERK_SECRET_KEY` is set** (the signing
 *   keys then come from the Backend API, which does not name the issuer); the
 *   signature still ties the token to the instance. Set the publishable key
 *   too. Clerk issues tokens as its own Frontend API URL even when that API is
 *   served through a proxy, so a proxied `CLERK_JWKS_URL` with no publishable
 *   key needs `configureClerk({ issuer: 'https://clerk.example.com' })`.
 * - **To get `email` without a secret key**, add
 *   `{ "email": "{{user.primary_email_address}}" }` under Clerk Dashboard →
 *   Sessions → Customize session token. With a secret key the email comes
 *   from `GET /users/{id}` instead (cached for a minute per user), and a user
 *   Clerk reports as deleted or banned is rejected at once rather than when
 *   their last token expires.
 * - Signing keys are cached for 5 minutes and refetched when a token names an
 *   unknown `kid` (at most once per 30 seconds), so Clerk's key rotation needs
 *   no restart. `CLERK_JWKS_URL` and `CLERK_BASE_URL` must be `https://`
 *   (`http://` only for localhost and private-network hosts) without embedded
 *   credentials, and the secret key is sent to the Backend API base URL only.
 * - Configuration is lazy: env is read on EACH call — never at import time —
 *   so a key resolved into `process.env` after import is honored. API errors
 *   surface as `ClerkApiError` carrying `status`, `code` and `body`,
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing Clerk's status.
 * - `clerkRequest()` and the Backend API use Clerk's own snake_case names
 *   (`public_metadata`, `email_address`); the typed helpers take and return
 *   camelCase. Metadata changes go through `updateUserMetadata()`
 *   (`PATCH /users/{id}/metadata`, a deep merge) — since API version
 *   2026-05-12 the general user update endpoint no longer accepts metadata.
 * - This package is SERVER-ONLY. It throws immediately if bundled into
 *   browser/client code — import it only from server code, and never polyfill
 *   `Buffer`/`process` to silence the guard.
 *
 * @see https://clerk.com/docs/guides/sessions/manual-jwt-verification
 * @see https://clerk.com/docs/reference/backend-api
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './verify.js'
