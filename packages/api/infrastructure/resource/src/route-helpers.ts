/**
 * Helpers for a resource package's own route handlers: the signed-in user's id, a 401 for a
 * request without one, one route parameter as a string, and the `:id` parameter schema.
 *
 * They take {@link MoleculeRequest} and {@link MoleculeResponse}, so an Express `Request` and
 * `Response` pass as they are, and a resource that uses them depends on this package only, not
 * on an app's bond bundle.
 *
 * @module
 */

import { z } from 'zod'

import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'

import type { MoleculeRequest, MoleculeRequestHandler, MoleculeResponse } from './http-types.js'

/**
 * The signed-in user's id, from the session the auth middleware puts on `res.locals.session`.
 *
 * @param res - The response of the request.
 * @returns The user id, or null when the request has no session (the auth middleware did not
 *   run, or the request is anonymous).
 */
export function getUserId(res: MoleculeResponse): string | null {
  const session: unknown = res.locals.session
  if (typeof session !== 'object' || session === null || !('userId' in session)) return null
  return typeof session.userId === 'string' && session.userId ? session.userId : null
}

/**
 * Like {@link getUserId}, but answers 401 when the request has no session. It is for a route
 * function that answers through `res` itself (a package's own Express `routes.ts`); a handler
 * wrapped by `createRequestHandler` returns its answer instead and reads {@link getUserId}. Call
 * it at the top of the route function and return when it gives null:
 *
 * ```ts
 * const userId = requireUser(res)
 * if (!userId) return
 * ```
 *
 * @param res - The response of the request.
 * @returns The user id, or null after the 401 is sent.
 */
export function requireUser(res: MoleculeResponse): string | null {
  const id = getUserId(res)
  if (!id) {
    res.status(401).json({
      error: t('resource.error.unauthorized', undefined, { defaultValue: 'Unauthorized.' }),
    })
    return null
  }
  return id
}

/** Route middleware that requires a session carrying an authenticated user ID. */
export const authenticateResourceRoute: MoleculeRequestHandler = (_req, res, next) => {
  if (!getUserId(res)) {
    sendUnauthorized(res)
    return
  }
  next()
}

/**
 * One route parameter as a string. Express 5 types a parameter as `string | string[]` (a
 * repeated or wildcard segment is an array), so this takes the first value of an array.
 *
 * @param req - The request.
 * @param name - The parameter's name (default `id`).
 * @returns The parameter's value.
 */
export function getParamId(req: MoleculeRequest, name: string = 'id'): string {
  const value = req.params[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * The `:id` route parameter: any non-empty string. Pair it with a params validator
 * (`validateParams(idParamSchema)` from `@molecule/api-middleware-validation`, whose own
 * `idParamSchema` requires a UUID).
 */
export const idParamSchema = z.object({ id: z.string().min(1) })

/** Default upper bound for paginated list endpoints. */
export const DEFAULT_MAX_LIST_LIMIT = 100

/**
 * Read a single non-empty trimmed string from a query or route param value.
 *
 * @param value - Raw query or route param value.
 * @returns The trimmed string, or `undefined` when absent or blank.
 */
export function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

/**
 * Read a bounded positive integer page size (`1..max`) from a query param value.
 *
 * @param value - Raw query value.
 * @param max - Upper bound (default `100`).
 * @returns The clamped integer, or `undefined` when absent or non-numeric.
 */
export function queryLimit(
  value: unknown,
  max: number = DEFAULT_MAX_LIST_LIMIT,
): number | undefined {
  const parsed = parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.min(max, Math.max(1, parsed)) : undefined
}

/**
 * Read a non-negative integer pagination offset from a query param value.
 *
 * @param value - Raw query value.
 * @returns The clamped integer (`>= 0`), or `undefined` when absent or non-numeric.
 */
export function queryOffset(value: unknown): number | undefined {
  const parsed = parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined
}

/**
 * Send a translated JSON error response (`{ error, errorKey }`).
 *
 * @param res - Response to write to.
 * @param status - HTTP status code.
 * @param key - Translation key and stable error identifier.
 * @param fallback - English fallback text.
 */
export function sendError(
  res: MoleculeResponse,
  status: number,
  key: string,
  fallback: string,
): void {
  res.status(status).json({ error: t(key, undefined, { defaultValue: fallback }), errorKey: key })
}

/**
 * Answer a request that requires a signed-in viewer (`401`).
 *
 * @param res - Response to write to.
 */
export function sendUnauthorized(res: MoleculeResponse): void {
  sendError(res, 401, 'resource.error.unauthorized', 'Unauthorized.')
}

/**
 * Answer a request for a missing or inaccessible resource (`404`).
 *
 * @param res - Response to write to.
 * @param key - Translation key (default `'resource.error.notFound'`).
 * @param fallback - Fallback English message (default `'Not found.'`).
 */
export function sendNotFound(
  res: MoleculeResponse,
  key: string = 'resource.error.notFound',
  fallback: string = 'Not found.',
): void {
  sendError(res, 404, key, fallback)
}

/**
 * Answer an unauthorized mutation attempt (`403`).
 *
 * @param res - Response to write to.
 * @param key - Translation key (default `'resource.error.forbidden'`).
 * @param fallback - Fallback English message (default `'Forbidden.'`).
 */
export function sendForbidden(
  res: MoleculeResponse,
  key: string = 'resource.error.forbidden',
  fallback: string = 'Forbidden.',
): void {
  sendError(res, 403, key, fallback)
}

/**
 * Format Zod validation issues as a `400` JSON error response.
 *
 * @param res - Response to write to.
 * @param key - Stable error identifier (e.g. `'article.error.validationFailed'`).
 * @param issues - Validation issues returned by `schema.safeParse`.
 */
export function sendValidationError(
  res: MoleculeResponse,
  key: string,
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): void {
  res.status(400).json({
    error: issues
      .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
      .join(', '),
    errorKey: key,
  })
}

/**
 * Log an internal error through the bonded logger and send a sanitized `500` JSON error.
 *
 * @param res - Response to write to.
 * @param key - Stable error identifier.
 * @param message - Safe public fallback message.
 * @param error - Original failure for structured logging.
 * @param context - Optional extra log fields.
 */
export function sendServerError(
  res: MoleculeResponse,
  key: string,
  message: string,
  error: unknown,
  context?: Record<string, unknown>,
): void {
  getLogger().error(message, { ...context, error })
  sendError(res, 500, key, message)
}
