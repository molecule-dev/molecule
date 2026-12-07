/**
 * Express CORS implementation.
 *
 * @module
 */

import createCors from 'cors'

import type { CorsOptions, Middleware } from '@molecule/api-middleware-cors'
import { createDefaultCorsOptions } from '@molecule/api-middleware-cors'

/**
 * The Express CORS provider.
 *
 * Allows requests from:
 * - `APP_ORIGIN` environment variable
 * - `SITE_ORIGIN` environment variable
 * - `https://localhost` and `http://localhost` for development
 * - `capacitor://localhost` for mobile apps
 * - `capacitor-electron://-` for Electron apps
 * - Custom `APP_URL_SCHEME` for mobile apps
 *
 * Exposes the auth token response headers for JWT auth — `authorization` (the
 * header the API actually sets the bearer token on) plus the legacy
 * `set-authorization`. Without `authorization` exposed, a cross-origin app/API
 * deployment cannot read the OAuth-exchange token (the in-memory bearer path).
 * Safe: the origin list above is a strict allowlist (never `*`), so only trusted
 * origins can make the credentialed request and read the exposed header.
 *
 * Lazily initialized so that secrets are resolved before reading env vars.
 */
let _cors: ReturnType<typeof createCors> | null = null

/**
 * CORS middleware provider that delegates to the lazily-initialized `cors` handler.
 * Allows requests from `APP_ORIGIN`, `SITE_ORIGIN`, localhost, and Capacitor/Electron schemes.
 * @param req - The incoming request object.
 * @param res - The response object.
 * @param next - The next middleware function.
 * @returns The result of the CORS handler invocation.
 */
export const provider: Middleware = (req, res, next) =>
  (_cors ??= createCors(createDefaultCorsOptions(process.env) as createCors.CorsOptions))(
    req as never,
    res as never,
    next,
  )

/**
 * Factory for creating CORS middleware with fully custom options, bypassing the default origin list.
 * @param options - CORS configuration passed directly to the `cors` package.
 * @returns A `Middleware` that applies the specified CORS policy.
 */
export const corsFactory = (options: CorsOptions): Middleware => {
  const handler = createCors(options as createCors.CorsOptions)
  return (req, res, next) => handler(req as never, res as never, next)
}
