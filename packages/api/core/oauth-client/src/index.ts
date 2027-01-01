/**
 * Provider-agnostic OAuth 2.0 client interface for molecule.dev.
 *
 * Defines the `OAuthClientProvider` interface for consuming external OAuth 2.0
 * APIs: building authorization URLs, exchanging codes for tokens, refreshing
 * tokens, making authenticated requests, and revoking access. Bond packages
 * (generic OAuth2, etc.) implement this interface. Application code uses the
 * convenience functions (`getAuthorizationUrl`, `getToken`, `refreshToken`,
 * `request`, `revokeToken`) which delegate to the bonded provider.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **External delegated APIs only:** use for external integrations (calendar, repo, CRM); use `@molecule/api-oauth` + `@molecule/api-resource-user` for login. Keep `clientSecret` and tokens server-side.
 * - **PKCE & atomic callback state:** generate random `state` and `S256` `codeChallenge` in `getAuthorizationUrl()`, store hashed `state` + encrypted `codeVerifier`, and atomically consume once before `getToken()`.
 * - **Callback validation & granted scopes:** reject unknown, reused, expired, or wrong-user `state` before `getToken(..., { codeVerifier })`, and verify required scopes in `tokens.scope` before saving.
 * - **Per-user encryption context:** encrypt `codeVerifier`, `accessToken`, and `refreshToken` at rest via `@molecule/api-encryption` with per-user AAD (for example `encrypt(val, \`oauth:${userId}\`)`).
 * - **Refresh-token retention & expiry:** retain the existing stored `refreshToken` when re-consent or `refreshToken()` omits a replacement; convert ISO `expiresAt` to epoch-ms via `Date.parse()`.
 * - **Manual refresh & disconnect revocation:** `request()` does not auto-refresh; refresh via `refreshToken()` on expiry and call `revokeToken()` on disconnect before deleting local credentials.
 *
 * @example
 * ```typescript
 * import { createHash, randomBytes } from 'node:crypto'
 * import { setProvider, getAuthorizationUrl, getToken } from '@molecule/api-oauth-client'
 * import { provider as oauth } from '@molecule/api-oauth-client-generic'
 *
 * setProvider(oauth)
 *
 * const cfg = {
 *   id: 'github',
 *   clientId: 'client-id',
 *   clientSecret: 'client-secret',
 *   authorizationUrl: 'https://provider.example/authorize',
 *   tokenUrl: 'https://provider.example/token',
 *   redirectUri: 'https://app.example/callback',
 *   scopes: ['user', 'repo'],
 * }
 *
 * const state = randomBytes(32).toString('base64url')
 * const codeVerifier = randomBytes(32).toString('base64url')
 * const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
 * export const authUrl = getAuthorizationUrl(cfg, { state, codeChallenge, codeChallengeMethod: 'S256' })
 * export const exchangeCode = (code: string) => getToken(cfg, code, { codeVerifier })
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual connect-account flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip). Stub only the external
 * third-party consent/token endpoint where live consent cannot run in-sandbox:
 * - [ ] Connect flow runs `getAuthorizationUrl` -> callback -> `getToken`, persists
 *   encrypted tokens per user, and rejects missing/reused/mismatched `state` before exchange.
 * - [ ] Authenticated calls via `request()` use the user's stored token; expired tokens
 *   trigger a single `refreshToken()` and persist rotated tokens while retaining existing
 *   `refreshToken` when omitted.
 * - [ ] Disconnect calls `revokeToken()`, deletes local tokens, and keeps `clientSecret`
 *   and tokens strictly server-side and user-scoped.
 *
 * @module
 */

// Type exports
export * from './browser-guard.js'
export * from './types.js'

// Provider exports
export * from './provider.js'
