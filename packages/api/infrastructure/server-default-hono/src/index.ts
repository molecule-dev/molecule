/**
 * Hono Fetch server and adapter for Molecule resource handlers.
 * The server mounts resources under `/api` and exposes `/health`.
 *
 * @example
 * ```typescript
 * import { createServer } from '@molecule/api-server-default-hono'
 *
 * const app = await createServer({
 *   setup: async () => {
 *     // Bond database, middleware, and providers before routes handle requests.
 *   },
 *   mount: (router) => {
 *     router.get('/ping', (_req, res) => {
 *       res.status(200).json({ ok: true })
 *     })
 *   },
 * })
 *
 * export default { fetch: app.fetch }
 * ```
 *
 * @remarks
 * Pass the server's `fetch` to `Bun.serve`, `Deno.serve`, a Workers fetch handler,
 * or `@hono/node-server`. Supply the database and secrets in setup. On Workers,
 * use `@molecule/api-database-d1` with an explicit D1 binding.
 *
 * Register a resource's handlers with `router.get(path, handler)` and the other
 * HTTP methods. Use `router.app` for native Hono routes. Register raw-body webhooks
 * with `beforeBodyParser` and verify their signatures against the original request.
 *
 * See the [runtime matrix and conformance suite](../../EDGE_COMPATIBILITY.md).
 *
 * @module
 */
export * from './router.js'
export * from './server.js'
export * from './types.js'
