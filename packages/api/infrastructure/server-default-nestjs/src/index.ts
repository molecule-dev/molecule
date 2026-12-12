/**
 * NestJS server, `MoleculeModule` DI container, process-lifecycle manager, and adapter for
 * Molecule resource handlers.
 *
 * Bootstraps a NestJS application (`NestFactory.create`) with `MoleculeModule` bridging
 * `@molecule/api-bond` into NestJS dependency injection, mounts Molecule resources under `/api`,
 * exposes `/health`, `/health/live`, and `/health/ready`, handles JSON/URL-encoded/raw/multipart
 * bodies, HttpOnly and HMAC-signed cookies, credentialed CORS, sanitized error classification and
 * error tracking, realtime HTTP server attachment (Socket.IO / WebSocket / SSE), and graceful
 * shutdown on SIGTERM/SIGINT.
 *
 * @example
 * ```ts
 * import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-nestjs'
 * import { createServer } from '@molecule/api-server-default-nestjs'
 *
 * const app = await createServer({
 *   setup: () => setupDefaultBonds({ pool, store, env: process.env }),
 *   mount: mountDefaultRoutes,
 *   production: process.env.NODE_ENV === 'production',
 * })
 *
 * await app.listen(Number(process.env.PORT ?? 4000), '0.0.0.0')
 * ```
 *
 * @module
 */
export * from './error.js'
export * from './exception-filter.js'
export * from './lifecycle.js'
export * from './module.js'
export * from './response.js'
export * from './router.js'
export * from './server.js'
export * from './types.js'
