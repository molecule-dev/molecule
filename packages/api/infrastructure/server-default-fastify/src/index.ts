/**
 * Fastify 5 server, process-lifecycle manager, and adapter for Molecule resource handlers.
 *
 * Mounts Molecule resources under `/api`, exposes `/health`, `/health/live`, and `/health/ready`,
 * handles JSON/URL-encoded/raw/multipart bodies, HttpOnly and HMAC-signed cookies, credentialed
 * CORS, sanitized error classification and error tracking, realtime HTTP server attachment
 * (Socket.IO / WebSocket / SSE), and graceful shutdown on SIGTERM/SIGINT.
 *
 * @example
 * ```ts
 * import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-fastify'
 * import { createServer } from '@molecule/api-server-default-fastify'
 *
 * const app = await createServer({
 *   setup: () => setupDefaultBonds({ pool, store, env: process.env }),
 *   mount: mountDefaultRoutes,
 *   production: process.env.NODE_ENV === 'production',
 * })
 *
 * await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 4000) })
 * ```
 *
 * @module
 */
export * from './error.js'
export * from './lifecycle.js'
export * from './response.js'
export * from './router.js'
export * from './server.js'
export * from './types.js'
