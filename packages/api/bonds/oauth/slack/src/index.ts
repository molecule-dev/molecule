/**
 * Slack OAuth (Sign in with Slack OpenID Connect) provider for molecule.dev.
 *
 * ## Setup
 *
 * 1. Open [Slack API Apps](https://api.slack.com/apps) and create a new app (or select an existing one).
 *
 * 2. Open **Basic Information → App Credentials**:
 *
 *    - Copy the **Client ID** into `OAUTH_SLACK_CLIENT_ID`.
 *    - Copy the **Client Secret** into `OAUTH_SLACK_CLIENT_SECRET`.
 *
 * 3. Open **OAuth & Permissions → Redirect URLs** and add your app's development origin (e.g. `http://localhost:3000`) and production origin (`APP_ORIGIN`).
 *
 * 4. Under **Manage Distribution**, enable **Public Distribution** (required by Slack for Sign in with Slack across workspaces; listing in the Slack App Directory is optional).
 *
 * 5. Restart your API so it picks up the environment variables.
 *
 * > **Your users should now be able to log in via Slack!**
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-oauth-slack --workspace=api
 * // Env: OAUTH_SLACK_CLIENT_ID, OAUTH_SLACK_CLIENT_SECRET (server-only).
 * import { bond } from '@molecule/api-bond'
 * import { getAuthorizeUrl, serverName, verify } from '@molecule/api-oauth-slack'
 *
 * // api/src/bonds/oauth-slack.ts, called from setupBonds() — the `oauth`
 * // category is NAMED: providers coexist, and the bond name IS the
 * // serverName ('slack').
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
