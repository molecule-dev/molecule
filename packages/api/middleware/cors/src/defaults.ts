import type { CorsOptions } from './types.js'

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
 * Standard Capacitor / Electron WebView origins:
 * - iOS Capacitor WebView (`capacitor://localhost`)
 * - Android Capacitor 4+ WebView (`https://localhost`, default `androidScheme: 'https'`)
 * - Electron Capacitor shell (`capacitor-electron://-`)
 */
export const CAPACITOR_ORIGINS = [
  'capacitor://localhost',
  'https://localhost',
  'capacitor-electron://-',
] as const

/**
 * Builds the standard CORS allowlist from explicit application configuration.
 *
 * Includes `capacitor://localhost` and `capacitor-electron://-` by default. Set
 * `CAPACITOR_ANDROID=true` (or `CAPACITOR_ANDROID_HOSTNAME=<host>`) to also allow
 * Capacitor Android's `https://localhost` (or custom `https://<host>`) WebView
 * origin in production without exposing localhost on web-only deployments.
 *
 * @param env - Runtime configuration containing optional origin overrides.
 * @returns The allowed origins and auth headers for browser clients.
 */
export function createDefaultCorsOptions(
  env: Readonly<Record<string, string | undefined>>,
): CorsOptions {
  const origins: (string | RegExp)[] = [`capacitor://localhost`, `capacitor-electron://-`]
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') {
    origins.push(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/)
  }
  const seen = new Set<string>(origins.filter((o): o is string => typeof o === 'string'))
  if (env.CAPACITOR_ANDROID === 'true' || env.CAPACITOR_ANDROID === '1') {
    const rawHost = env.CAPACITOR_ANDROID_HOSTNAME?.trim()
    const host = rawHost && /^[a-z0-9.-]+$/i.test(rawHost) ? rawHost : 'localhost'
    const androidOrigin = `https://${host}`
    if (!seen.has(androidOrigin)) {
      seen.add(androidOrigin)
      origins.push(androidOrigin)
    }
  }
  for (const raw of [env.APP_ORIGIN, env.SITE_ORIGIN, env.CORS_ORIGIN, env.APP_URL]) {
    for (const origin of parseEnvOrigins(raw)) {
      if (!seen.has(origin)) {
        seen.add(origin)
        origins.push(origin)
      }
    }
  }
  if (env.APP_URL_SCHEME) {
    const custom = `${env.APP_URL_SCHEME}://-`
    if (!seen.has(custom)) origins.push(custom)
  }
  return { origin: origins, credentials: true, exposedHeaders: 'authorization, set-authorization' }
}
