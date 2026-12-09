/**
 * Facebook OAuth provider for molecule.dev.
 *
 * ## Setup
 *
 * 1. Open [Meta for Developers](https://developers.facebook.com/apps/) and create an app (or select an existing one).
 *
 * 2. Add the **Facebook Login** product.
 *
 * 3. Under **Facebook Login → Settings**, add your app's development origin (e.g. `http://localhost:3000`) and production origin (`APP_ORIGIN`) to **Valid OAuth Redirect URIs**.
 *
 * 4. Under **App Settings → Basic**:
 *
 *    - Copy **App ID** into `OAUTH_FACEBOOK_CLIENT_ID`.
 *    - Copy **App Secret** into `OAUTH_FACEBOOK_CLIENT_SECRET`.
 *
 * 5. Restart your API so it picks up the environment variables.
 *
 * > **Your users should now be able to log in via Facebook!**
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-oauth-facebook --workspace=api
 * // Env: OAUTH_FACEBOOK_CLIENT_ID, OAUTH_FACEBOOK_CLIENT_SECRET (server-only).
 * import { bond } from '@molecule/api-bond'
 * import { getAuthorizeUrl, serverName, verify } from '@molecule/api-oauth-facebook'
 *
 * // api/src/bonds/oauth-facebook.ts, called from setupBonds() — the `oauth`
 * // category is NAMED: providers coexist, and the bond name IS the
 * // serverName ('facebook').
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
