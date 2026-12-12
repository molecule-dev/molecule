/**
 * Default middleware, user, device, and session bonds for a Molecule Fastify 5 API.
 *
 * @example
 * ```ts
 * import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-fastify'
 * import { createServer } from '@molecule/api-server-default-fastify'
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
 * Store it in your runtime secret manager and keep the same value across instances.
 * Existing bcrypt password hashes remain usable alongside scrypt.
 *
 * Set `APP_ORIGIN` to the frontend's origin for credentialed cross-origin requests.
 * Supply `SESSION_SECRET` when a route signs cookies. Provide a real `EmailTransport`
 * for password-reset delivery and a shared rate limiter for multi-instance deployments.
 *
 * @module
 */
export * from './routes.js'
export * from './setup.js'
