/**
 * Subscriber route definitions.
 *
 * Declarative routing — mlcl inject reads these to generate the Express router.
 *
 * @module
 */

/**
 * The public `confirm` and `unsubscribe` endpoints use the delivered token as
 * the credential. Creating a subscription issues both tokens and is admin-only.
 * Listing, reading, and deletion expose / mutate subscriber PII and are also gated
 * **admin-only** by the `requireAdmin` middleware (a real `requestHandlerMap`
 * key — see {@link requireAdmin} — so the injector preserves it; the previously
 * declared global `'authenticate'` string was silently dropped by the route
 * scanner, leaving these routes open to any authenticated user). Each handler
 * additionally re-checks admin authorization internally, so the gate holds even
 * if a consumer wires the routes without applying these middlewares.
 */
export const routes = [
  {
    method: 'post',
    path: '/subscribers',
    handler: 'subscribe',
    middlewares: ['requireAdmin', 'rateLimitSubscribe'],
  },
  {
    method: 'get',
    path: '/subscribers/confirm/:token',
    handler: 'confirm',
    middlewares: ['rateLimitConfirm'],
  },
  {
    method: 'post',
    path: '/subscribers/unsubscribe/:token',
    handler: 'unsubscribe',
    middlewares: ['rateLimitUnsubscribe'],
  },
  { method: 'get', path: '/subscribers', handler: 'list', middlewares: ['requireAdmin'] },
  { method: 'get', path: '/subscribers/:id', handler: 'read', middlewares: ['requireAdmin'] },
  { method: 'delete', path: '/subscribers/:id', handler: 'del', middlewares: ['requireAdmin'] },
] as const
