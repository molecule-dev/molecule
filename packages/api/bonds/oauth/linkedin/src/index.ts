/**
 * LinkedIn OAuth (OpenID Connect) provider for molecule.dev.
 *
 * ## Setup
 *
 * 1. Open the [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps) and create an app (or select an existing one).
 *
 * 2. Under **Products**, request/add **Sign In with LinkedIn using OpenID Connect**.
 *
 * 3. Under **Auth**:
 *
 *    - Copy **Client ID** into `OAUTH_LINKEDIN_CLIENT_ID`.
 *    - Copy **Client Secret** into `OAUTH_LINKEDIN_CLIENT_SECRET`.
 *    - Under **OAuth 2.0 settings → Authorized redirect URLs for your app**, add your development origin (e.g. `http://localhost:3000`) and production origin (`APP_ORIGIN`).
 *
 * 4. Restart your API so it picks up the environment variables.
 *
 * > **Your users should now be able to log in via LinkedIn!**
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-oauth-linkedin --workspace=api
 * // Env: OAUTH_LINKEDIN_CLIENT_ID, OAUTH_LINKEDIN_CLIENT_SECRET (server-only).
 * import { bond } from '@molecule/api-bond'
 * import { getAuthorizeUrl, serverName, verify } from '@molecule/api-oauth-linkedin'
 *
 * // api/src/bonds/oauth-linkedin.ts, called from setupBonds() — the `oauth`
 * // category is NAMED: providers coexist, and the bond name IS the
 * // serverName ('linkedin').
 * bond('oauth', serverName, { serverName, verify, getAuthorizeUrl })
 * ```
 *
 * @module
 */

export * from './authorize.js'
export * from './browser-guard.js'
export * from './secrets.js'
export * from './types.js'
export * from './verify.js'
