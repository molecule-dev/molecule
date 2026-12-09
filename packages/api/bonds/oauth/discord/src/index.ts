/**
 * Discord OAuth provider for molecule.dev.
 *
 * ## Setup
 *
 * 1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application (or select an existing one).
 *
 * 2. Open **OAuth2 → General**.
 *
 *    - Copy the **Client ID** into `OAUTH_DISCORD_CLIENT_ID`.
 *    - Reset/copy the **Client Secret** into `OAUTH_DISCORD_CLIENT_SECRET`.
 *    - Under **Redirects**, add your app's development origin (e.g. `http://localhost:3000`) and production origin (`APP_ORIGIN`).
 *
 * 3. Restart your API so it picks up the environment variables.
 *
 * > **Your users should now be able to log in via Discord!**
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-oauth-discord --workspace=api
 * // Env: OAUTH_DISCORD_CLIENT_ID, OAUTH_DISCORD_CLIENT_SECRET (server-only).
 * import { bond } from '@molecule/api-bond'
 * import { getAuthorizeUrl, serverName, verify } from '@molecule/api-oauth-discord'
 *
 * // api/src/bonds/oauth-discord.ts, called from setupBonds() — the `oauth`
 * // category is NAMED: providers coexist, and the bond name IS the
 * // serverName ('discord').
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
