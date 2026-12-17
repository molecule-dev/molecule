/**
 * External authentication provider using Firebase Auth — first-class support
 * for apps imported into molecule.dev that sign their users in with Firebase.
 *
 * Implements the `@molecule/api-external-auth` contract: the exported
 * `provider` verifies the Firebase ID token the app's frontend already sends
 * (`await user.getIdToken()`) and returns `{ userId, email }`, or `null` for a
 * token that cannot be verified. It needs only `FIREBASE_PROJECT_ID` — a
 * PUBLIC value, the `projectId` of the app's `firebaseConfig`. No service
 * account, no Firebase Admin SDK. Two tiers:
 *
 * - **Signature tier** (`FIREBASE_PROJECT_ID` only): the token's RS256
 *   signature is checked against Google's public keys, then its `iss`, `aud`,
 *   `sub`, `exp`, `iat` and `auth_time` claims. No call to Google per request:
 *   the keys are cached.
 * - **Lookup tier** (add `FIREBASE_WEB_API_KEY`, the `apiKey` of the app's
 *   `firebaseConfig`): every verified token is also sent to Identity Toolkit's
 *   `accounts:lookup`, so a disabled or deleted account, or a token revoked
 *   after it was issued, is rejected at once instead of when the token
 *   expires (up to an hour later). Costs one request to Google per
 *   verification.
 *
 * `verifyFirebaseIdToken()` returns the same verdict with more detail
 * (`emailVerified`, the token's claims including custom claims, and the
 * account record when the lookup ran). Settings come from `configureFirebase()`
 * or, lazily on each call, from env: `FIREBASE_PROJECT_ID`,
 * `FIREBASE_WEB_API_KEY`, `FIREBASE_JWKS_URL`, `FIREBASE_AUTH_BASE_URL`.
 *
 * @example
 * ```ts
 * import { setProvider, verifyUserToken } from '@molecule/api-external-auth'
 * import { provider } from '@molecule/api-external-auth-firebase'
 *
 * // bonds.ts — wire the provider once at startup.
 * setProvider(provider)
 *
 * // In a route — verify the ID token the frontend sends as `Authorization: Bearer <token>`.
 * const authorization = 'Bearer <firebase-id-token>'
 * const user = await verifyUserToken(authorization.replace(/^Bearer /, ''))
 * // `null` is a bad or expired token: answer 401, never 500.
 * const status = user ? 200 : 401
 * const body = user ? { userId: user.userId, email: user.email } : { error: 'Invalid session.' }
 * ```
 *
 * @example
 * ```ts
 * import { hasAccountLookup, verifyFirebaseIdToken } from '@molecule/api-external-auth-firebase'
 *
 * // When a route needs more than the user id: a verified email, or custom claims.
 * const verified = await verifyFirebaseIdToken('<firebase-id-token>')
 * const isAdmin = verified?.emailVerified === true && verified.claims.admin === true
 *
 * // `account` is present only when FIREBASE_WEB_API_KEY is set.
 * const disabled = hasAccountLookup() ? verified?.account?.disabled : undefined
 * ```
 *
 * @remarks
 * - **Zero dependencies — global `fetch` and `node:crypto` only.** The keys
 *   come from Google's JWK Set
 *   (`https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`)
 *   and are cached for the response's `Cache-Control: max-age` (held between
 *   1 minute and 24 hours). A key id missing from the cache triggers one
 *   refetch, at most every 30 seconds. `FIREBASE_JWKS_URL` overrides the
 *   endpoint and may serve either a JWK Set or Google's X.509 certificate map
 *   (`https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`).
 *   Only RSA keys of 2048 bits or more are trusted.
 * - **`FIREBASE_PROJECT_ID` must be the project the frontend signs in to.** A
 *   token for any other project is refused (`null`), and the first such token
 *   logs a warning naming both projects. If it is not set at all,
 *   verification throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming the key.
 * - **A bad token is `null`; an outage is an error.** Empty, malformed,
 *   forged, expired, wrong-project and revoked tokens all resolve `null` — map
 *   that to a 401. When Google's key endpoint or Identity Toolkit cannot be
 *   reached or answers with an error, verification throws
 *   `FirebaseAuthApiError` (`status`, `code`, `body`) instead: signing every
 *   user out because Google had an outage would be wrong. The error is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing Google's status.
 * - **Without `FIREBASE_WEB_API_KEY` a token stays valid until it expires**
 *   (one hour at most), even if the account was disabled or its sessions were
 *   revoked meanwhile. Set the key when that window matters.
 * - **The Web API key must allow server-side calls.** A key restricted to
 *   HTTP referrers (a browser-only key) is refused by Identity Toolkit with a
 *   403 and every verification then throws. Use a key with no application
 *   restriction, or one restricted to the server's IP addresses, that allows
 *   the Identity Toolkit API. The key is sent in the `X-Goog-Api-Key` header,
 *   never in the URL.
 * - **`email` is not proof of identity unless `emailVerified` is true.**
 *   Anyone can sign up with someone else's address. Key server-side records on
 *   `userId`, and read `emailVerified` from `verifyFirebaseIdToken()` before
 *   trusting an email for access decisions.
 * - **ID tokens only.** Firebase session cookies (a different issuer and key
 *   set) and Auth emulator tokens (unsigned, `alg: none`) are refused. Pass
 *   the raw token, without the `Bearer ` prefix.
 * - **Endpoint overrides must be `https://`** (`http://` is accepted for
 *   localhost only): `FIREBASE_JWKS_URL` decides which keys are trusted and
 *   `FIREBASE_AUTH_BASE_URL` receives the user's ID token.
 * - This package is SERVER-ONLY. It throws immediately if bundled into
 *   browser/client code — import it only from server code, and never polyfill
 *   `Buffer`/`process` to silence the guard.
 *
 * @see https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
