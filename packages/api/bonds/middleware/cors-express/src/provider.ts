/**
 * Express CORS implementation.
 *
 * @module
 */

import createCors from 'cors'

import type { CorsOptions, Middleware } from '@molecule/api-middleware-cors'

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
 * Parse a comma-separated origin env var into normalized origin strings.
 * Strips trailing slashes/paths from valid http(s) URLs so `APP_URL=https://app.example.com/`
 * matches the browser's `Origin: https://app.example.com` header.
 */
function parseEnvOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.push(parsed.origin)
        continue
      }
    } catch (_error) {
      // Non-URL custom scheme or exact origin string — preserve as trimmed.
    }
    out.push(trimmed)
  }
  return out
}

/**
 * Returns the lazily-initialized CORS middleware. On first call, reads `APP_ORIGIN`,
 * `SITE_ORIGIN`, `CORS_ORIGIN`, `APP_URL`, and `APP_URL_SCHEME` from env and configures
 * the allowed origins list.
 * @returns The configured `cors` middleware handler.
 */
function getLazyCors(): ReturnType<typeof createCors> {
  if (!_cors) {
    const origins: (string | RegExp)[] = [`capacitor://localhost`, `capacitor-electron://-`]
    if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') {
      origins.push(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/)
    }
    const seen = new Set<string>(origins.filter((o): o is string => typeof o === 'string'))
    for (const raw of [
      process.env.APP_ORIGIN,
      process.env.SITE_ORIGIN,
      process.env.CORS_ORIGIN,
      process.env.APP_URL,
    ]) {
      for (const origin of parseEnvOrigins(raw)) {
        if (!seen.has(origin)) {
          seen.add(origin)
          origins.push(origin)
        }
      }
    }
    if (process.env.APP_URL_SCHEME) {
      const custom = `${process.env.APP_URL_SCHEME}://-`
      if (!seen.has(custom)) origins.push(custom)
    }

    _cors = createCors({
      origin: origins,
      credentials: true,
      exposedHeaders: `authorization, set-authorization`,
    } as createCors.CorsOptions)
  }
  return _cors
}

/**
 * CORS middleware provider that delegates to the lazily-initialized `cors` handler.
 * Allows requests from `APP_ORIGIN`, `SITE_ORIGIN`, localhost, and Capacitor/Electron schemes.
 * @param req - The incoming request object.
 * @param res - The response object.
 * @param next - The next middleware function.
 * @returns The result of the CORS handler invocation.
 */
export const provider: Middleware = (req, res, next) =>
  getLazyCors()(req as never, res as never, next)

/**
 * Factory for creating CORS middleware with fully custom options, bypassing the default origin list.
 * @param options - CORS configuration passed directly to the `cors` package.
 * @returns A `Middleware` that applies the specified CORS policy.
 */
export const corsFactory = (options: CorsOptions): Middleware => {
  const handler = createCors(options as createCors.CorsOptions)
  return (req, res, next) => handler(req as never, res as never, next)
}
