/**
 * Static site configuration, `.env` loading, URL normalization, and safe
 * relative output-path helpers.
 *
 * Reuses `normalizeBasePath` and `resolveMountedDir` directly from
 * `@molecule/api-static-verify` without duplication.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { normalizeBasePath, resolveMountedDir } from '@molecule/api-static-verify'

import type { SiteConfig, SiteConfigOverrides, SiteRoutePolicy } from './types.js'

export { normalizeBasePath, resolveMountedDir }

/** Default route policy for item pages, raw Markdown copies, and tag archives. */
export const DEFAULT_SITE_ROUTES: SiteRoutePolicy = {
  postPath: (slug) => `posts/${encodeURIComponent(slug)}/`,
  postMarkdownPath: (slug) => `posts/${encodeURIComponent(slug)}.md`,
  tagPath: (tag) => `tags/${encodeURIComponent(tag)}/`,
}

/**
 * Load key=value pairs from `.env` in `rootDir` without overriding variables
 * already defined in `targetEnv` (defaults to `process.env`).
 *
 * @param rootDir - Directory containing an optional `.env` file.
 * @param targetEnv - Environment map to populate when keys are absent.
 * @returns Map of key-value pairs loaded from `.env`.
 */
export function loadEnvFile(
  rootDir: string,
  targetEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const loaded: Record<string, string> = {}
  const envPath = join(rootDir, '.env')
  if (!existsSync(envPath)) return loaded
  const raw = readFileSync(envPath, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key) {
      loaded[key] = val
      if (targetEnv[key] === undefined) {
        targetEnv[key] = val
      }
    }
  }
  return loaded
}

/**
 * Validate and normalize `SITE_URL` as an `http:` or `https:` origin without
 * credentials, query strings, fragments, or non-root paths.
 *
 * @param raw - Raw `SITE_URL` value (defaults to `'https://example.com'`).
 * @returns Canonical origin string (for example `'https://example.com'`).
 */
export function normalizeSiteUrl(raw?: string): string {
  const cleaned = (raw ?? 'https://example.com').trim() || 'https://example.com'
  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch (error) {
    throw new Error(`Invalid SITE_URL "${cleaned}": must be an absolute http(s) URL`, {
      cause: error,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid SITE_URL "${cleaned}": protocol must be http: or https:`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `Invalid SITE_URL "${cleaned}": credentials, query strings, and fragments are not allowed`,
    )
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`Invalid SITE_URL "${cleaned}": put subpaths in BASE_PATH instead of SITE_URL`)
  }
  return parsed.origin
}

/**
 * Resolve static site configuration from explicit overrides, environment
 * variables, optional `.env` file, and defaults.
 *
 * @param overrides - Explicit configuration overrides and optional isolated `env`.
 * @returns Canonical resolved {@link SiteConfig}.
 */
export function resolveSiteConfig(overrides: SiteConfigOverrides = {}): SiteConfig {
  const rootDir = resolve(overrides.rootDir ?? process.cwd())
  const env: Record<string, string | undefined> = overrides.env ? { ...overrides.env } : process.env
  if (overrides.loadDotEnv !== false) {
    loadEnvFile(rootDir, env)
  }
  const siteUrl = normalizeSiteUrl(overrides.siteUrl ?? env.SITE_URL ?? 'https://example.com')
  const basePath = normalizeBasePath(overrides.basePath ?? env.BASE_PATH ?? '/')
  const rawPostsPerPage = overrides.postsPerPage ?? Number(env.POSTS_PER_PAGE)
  const postsPerPage =
    Number.isFinite(rawPostsPerPage) && rawPostsPerPage >= 1 ? Math.floor(rawPostsPerPage) : 10
  return {
    title: overrides.title ?? env.SITE_TITLE ?? overrides.defaultTitle ?? 'Static Site',
    description:
      overrides.description ??
      env.SITE_DESCRIPTION ??
      overrides.defaultDescription ??
      'Static site built with Molecule.',
    siteUrl,
    basePath,
    mountBasePath:
      overrides.mountBasePath ?? (env.MOUNT_BASE_PATH === '1' || env.MOUNT_BASE_PATH === 'true'),
    postsPerPage,
    rootDir,
    postsDir: resolve(overrides.postsDir ?? join(rootDir, 'posts')),
    publicDir: resolve(overrides.publicDir ?? join(rootDir, 'public')),
    outDir: resolve(overrides.outDir ?? join(rootDir, 'dist')),
  }
}

/**
 * Prefix a site-relative URL path with the normalized `basePath`.
 *
 * @param path - Site-relative path (for example `''`, `'about/'`, `'posts/hello/'`).
 * @param basePath - Deployment base path (normalized via {@link normalizeBasePath}).
 * @returns Base-prefixed path starting with `/`.
 */
export function withBase(path: string, basePath: string): string {
  const normalizedBase = normalizeBasePath(basePath)
  const clean = path.replace(/^\/+/, '')
  if (!clean) return normalizedBase
  return `${normalizedBase}${clean}`
}

/**
 * Build a canonical absolute URL (for canonical tags, RSS, Atom, `llms.txt`, and sitemaps).
 *
 * @param path - Site-relative path.
 * @param siteUrl - Site origin (validated via {@link normalizeSiteUrl}).
 * @param basePath - Deployment base path (normalized via {@link normalizeBasePath}).
 * @returns Absolute `http(s)` URL.
 */
export function absoluteUrl(path: string, siteUrl: string, basePath: string): string {
  const origin = normalizeSiteUrl(siteUrl)
  return `${origin}${withBase(path, basePath)}`
}

/**
 * Decode and validate a site-relative route path into safe POSIX path segments,
 * rejecting control characters, backslashes, malformed percent-encoding, and
 * `.` / `..` traversal segments.
 *
 * @param urlPath - Site-relative URL path.
 * @returns Safe decoded relative POSIX file path (never starting with `/`).
 */
export function toSafeRelPath(urlPath: string): string {
  const raw = urlPath.trim()
  if ([...raw].some((ch) => ch.charCodeAt(0) < 32 || ch === '\\')) {
    throw new Error(
      `Invalid output route "${urlPath}": control characters and backslashes are not allowed`,
    )
  }
  const stripped = raw.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!stripped) return ''
  const segments = stripped.split('/')
  const decodedSegments: string[] = []
  for (const seg of segments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    } catch (error) {
      throw new Error(`Invalid output route "${urlPath}": malformed percent-encoding`, {
        cause: error,
      })
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      [...decoded].some((ch) => ch.charCodeAt(0) < 32)
    ) {
      throw new Error(
        `Invalid output route "${urlPath}": dot, empty, or traversal path segments are not allowed`,
      )
    }
    decodedSegments.push(decoded)
  }
  return decodedSegments.join('/')
}

/**
 * Convert a directory-style route path (such as `'posts/hello/'` or `''`) into
 * a safe relative HTML index file path (`'posts/hello/index.html'` or `'index.html'`).
 *
 * @param urlPath - Site-relative URL path.
 * @returns Safe relative index file path.
 */
export function toIndexRelPath(urlPath: string): string {
  const safe = toSafeRelPath(urlPath)
  if (!safe) return 'index.html'
  if (safe.endsWith('.html')) return safe
  return `${safe}/index.html`
}
