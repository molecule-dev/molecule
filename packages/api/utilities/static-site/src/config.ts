/**
 * Static site configuration, `.env` loading, URL normalization, and safe
 * relative output-path helpers.
 *
 * Reuses `normalizeBasePath` and `resolveMountedDir` directly from
 * `@molecule/api-static-verify` without duplication.
 *
 * @module
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'

import { normalizeBasePath, resolveMountedDir } from '@molecule/api-static-verify'

import type { SiteConfig, SiteConfigOverrides, SiteRoutePolicy } from './types.js'

const MAX_SYMLINK_HOPS = 40
const PROTECTED_PROJECT_DIRS = ['src', '.git', 'node_modules'] as const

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
 * Canonicalize an existing or not-yet-created filesystem path by resolving
 * symlinks (including dangling symlink targets) via `realpath` on the nearest
 * existing ancestor and joining any remaining trailing segments.
 *
 * @param targetPath - Absolute or relative filesystem path.
 * @returns Canonical absolute path.
 */
export function canonicalizePath(targetPath: string): string {
  let current = resolve(targetPath)
  const trailing: string[] = []
  let hops = 0

  while (true) {
    try {
      const real = realpathSync(current)
      return trailing.length > 0 ? resolve(real, ...trailing.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error
      }
      // Check whether `current` itself is a dangling symbolic link and follow its target.
      try {
        const linkStat = lstatSync(current)
        if (linkStat.isSymbolicLink()) {
          hops += 1
          if (hops > MAX_SYMLINK_HOPS) {
            throw new Error(`Too many symbolic link levels while resolving "${targetPath}"`, {
              cause: error,
            })
          }
          const linkTarget = readlinkSync(current)
          current = resolve(dirname(current), linkTarget)
          continue
        }
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException | null)?.code
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatError
        }
      }
      const parent = dirname(current)
      if (parent === current) {
        return trailing.length > 0 ? resolve(current, ...trailing.reverse()) : current
      }
      trailing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Returns `true` when `parent` equals `child` or contains `child`.
 *
 * @param parent - Canonical or resolved ancestor candidate.
 * @param child - Canonical or resolved descendant candidate.
 * @returns `true` if `child` is `parent` or inside `parent`.
 */
function isSameOrContains(parent: string, child: string): boolean {
  if (parent === child) return true
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child.startsWith(prefix)
}

/**
 * Returns `true` when two directory paths overlap in either direction.
 *
 * @param a - First directory path.
 * @param b - Second directory path.
 * @returns `true` when `a` equals/contains `b` or `b` equals/contains `a`.
 */
function pathsOverlap(a: string, b: string): boolean {
  return isSameOrContains(a, b) || isSameOrContains(b, a)
}

/**
 * Rejects `candidate` when it already exists on disk as a non-directory file
 * (including a symbolic link to a non-directory file) or traverses through a
 * non-directory file (`ENOTDIR`).
 *
 * @param candidate - Resolved or canonical candidate output path.
 * @param rawOutDir - Original configured `outDir` string for error diagnostics.
 */
function assertNotExistingNonDirectory(candidate: string, rawOutDir: string): void {
  let lstat
  try {
    lstat = lstatSync(candidate)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return
    if (code === 'ENOTDIR') {
      throw new Error(`Unsafe outDir "${rawOutDir}": target path traverses a non-directory file`, {
        cause: error,
      })
    }
    throw error
  }
  if (lstat.isDirectory()) return
  if (lstat.isSymbolicLink()) {
    let targetStat
    try {
      targetStat = statSync(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT') return
      if (code === 'ENOTDIR') {
        throw new Error(
          `Unsafe outDir "${rawOutDir}": target path traverses a non-directory file`,
          {
            cause: error,
          },
        )
      }
      throw error
    }
    if (targetStat.isDirectory()) return
  }
  throw new Error(`Unsafe outDir "${rawOutDir}": target exists and is not a directory`)
}

/**
 * Verify that `site.outDir` cannot overwrite or delete `rootDir`, `postsDir`,
 * `publicDir`, protected project directories (`src`, `.git`, `node_modules`),
 * or any existing non-directory file during atomic staged publication.
 *
 * Canonicalizes paths (resolving symlinks and walking up to the nearest
 * existing parent for non-existent paths) and rejects any `outDir` that:
 * - is a filesystem root,
 * - equals or contains `rootDir`,
 * - overlaps `postsDir`, `publicDir`, or `<rootDir>/{src,.git,node_modules}` in
 *   either direction (lexically or via symlinks), or
 * - targets an existing non-directory file (for example `package.json` or `README.md`).
 *
 * @param site - Resolved directory paths for the static site build.
 * @throws {Error} When `outDir` is unsafe for destructive replacement.
 */
export function assertSafeOutDir(
  site: Pick<SiteConfig, 'rootDir' | 'postsDir' | 'publicDir' | 'outDir'>,
): void {
  const lexRoot = resolve(site.rootDir)
  const lexPosts = resolve(site.postsDir)
  const lexPublic = resolve(site.publicDir)
  const lexOut = resolve(site.outDir)

  const canonRoot = canonicalizePath(lexRoot)
  const canonPosts = canonicalizePath(lexPosts)
  const canonPublic = canonicalizePath(lexPublic)
  const canonOut = canonicalizePath(lexOut)

  if (lexOut === parse(lexOut).root || canonOut === parse(canonOut).root) {
    throw new Error(`Unsafe outDir "${site.outDir}": refusing to publish into filesystem root`)
  }
  if (isSameOrContains(lexOut, lexRoot) || isSameOrContains(canonOut, canonRoot)) {
    throw new Error(
      `Unsafe outDir "${site.outDir}": output directory must not equal or contain rootDir "${site.rootDir}"`,
    )
  }
  if (pathsOverlap(lexOut, lexPosts) || pathsOverlap(canonOut, canonPosts)) {
    throw new Error(
      `Unsafe outDir "${site.outDir}": output directory must not overlap postsDir "${site.postsDir}"`,
    )
  }
  if (pathsOverlap(lexOut, lexPublic) || pathsOverlap(canonOut, canonPublic)) {
    throw new Error(
      `Unsafe outDir "${site.outDir}": output directory must not overlap publicDir "${site.publicDir}"`,
    )
  }
  for (const protectedName of PROTECTED_PROJECT_DIRS) {
    const lexProtected = resolve(lexRoot, protectedName)
    const canonProtected = canonicalizePath(lexProtected)
    const canonRootProtected = resolve(canonRoot, protectedName)
    if (
      pathsOverlap(lexOut, lexProtected) ||
      pathsOverlap(canonOut, canonProtected) ||
      pathsOverlap(canonOut, canonRootProtected)
    ) {
      throw new Error(
        `Unsafe outDir "${site.outDir}": output directory must not equal or overlap protected project directory "${protectedName}"`,
      )
    }
  }
  assertNotExistingNonDirectory(lexOut, site.outDir)
  if (canonOut !== lexOut) {
    assertNotExistingNonDirectory(canonOut, site.outDir)
  }
}

/**
 * Build one isolated environment map by shallow-copying the base environment
 * (`overrides.env`, `extraEnv`, or `process.env`) and optionally loading
 * `<rootDir>/.env` into the copy without ever mutating `process.env` or caller
 * environment objects.
 *
 * @param overrides - Site configuration overrides (`rootDir`, `env`, `loadDotEnv`).
 * @param extraEnv - Optional additional environment overrides (for example `BuildSiteOptions.env`).
 * @returns Fresh isolated environment map.
 */
export function resolveSiteEnv(
  overrides: Pick<SiteConfigOverrides, 'rootDir' | 'env' | 'loadDotEnv'> = {},
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const rootDir = resolve(overrides.rootDir ?? process.cwd())
  const baseEnv = overrides.env ?? extraEnv ?? process.env
  const merged: Record<string, string | undefined> =
    overrides.env && extraEnv ? { ...overrides.env, ...extraEnv } : { ...baseEnv }
  if (overrides.loadDotEnv !== false) {
    loadEnvFile(rootDir, merged)
  }
  return merged
}

/**
 * Resolve static site configuration from explicit overrides, environment
 * variables, optional `.env` file, and defaults without mutating `process.env`.
 *
 * Relative `postsDir`, `publicDir`, and `outDir` overrides are resolved
 * against `rootDir` (never `process.cwd()`).
 *
 * @param overrides - Explicit configuration overrides and optional isolated `env`.
 * @returns Canonical resolved {@link SiteConfig}.
 */
export function resolveSiteConfig(overrides: SiteConfigOverrides = {}): SiteConfig {
  const rootDir = resolve(overrides.rootDir ?? process.cwd())
  const env = resolveSiteEnv(overrides)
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
    postsDir: resolve(rootDir, overrides.postsDir ?? 'posts'),
    publicDir: resolve(rootDir, overrides.publicDir ?? 'public'),
    outDir: resolve(rootDir, overrides.outDir ?? 'dist'),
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
