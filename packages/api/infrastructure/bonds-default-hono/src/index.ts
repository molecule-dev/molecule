/**
 * Default middleware, user, device, and session bonds for a Molecule Hono API.
 *
 * @example
 * ```ts
 * import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-hono'
 * import { createServer } from '@molecule/api-server-default-hono'
 *
 * const app = await createServer({
 *   setup: () => setupDefaultBonds({ pool, store, env }),
 *   mount: mountDefaultRoutes,
 *   production: env.NODE_ENV === 'production',
 * })
 * ```
 *
 * @remarks
 * Generate a persistent random `JWT_HMAC_SECRET` with at least 32 bytes of entropy.
 * Store it in the runtime secret manager and use the same value across instances.
 * Existing Express deployments using RS256 can keep their signing provider during
 * migration, or require users to sign in again when switching to HS256. Existing
 * bcrypt password hashes remain usable.
 *
 * Set `APP_ORIGIN` to the front end's origin for credentialed requests. Supply
 * `SESSION_SECRET` when a route signs cookies. Provide a real `EmailTransport` for
 * password-reset delivery and a shared rate limiter for multiple server instances
 * or Workers isolates.
 *
 * On Workers, apply D1 schema migrations before boot. Wire
 * `@molecule/api-scheduler-cloudflare` to the `scheduled` event for background work.
 *
 * @module
 */
export * from './routes.js'
export * from './setup.js'
