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
 * Builds the standard CORS allowlist from explicit application configuration.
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
