/**
 * Canonical base-path normalization and mounted directory containment helpers.
 *
 * @module
 */

import { resolve, sep } from 'node:path'

/**
 * Normalize a configured `BASE_PATH` to a canonical URL-encoded path starting and ending with `/`
 * (for example `'/'`, `'/blog/'`, `'/my%20docs/'`, `'/@alice/'`, or `'/C++/'`), rejecting control
 * characters, backslashes, malformed percent-encoding, and empty or dot-traversal segments.
 *
 * @param raw - Raw base path value (defaults to `'/'`).
 * @returns Canonical base path starting and ending with `/`.
 */
export function normalizeBasePath(raw?: string): string {
  const cleaned = (raw ?? '/').trim()
  if (!cleaned || cleaned === '/') return '/'
  if ([...cleaned].some((ch) => ch.charCodeAt(0) < 32 || ch === '\\')) {
    throw new Error(
      `Invalid BASE_PATH "${cleaned}": control characters and backslashes are not allowed`,
    )
  }
  const rawSegments = cleaned.replace(/^\/+|\/+$/g, '').split('/')
  const encodedSegments: string[] = []
  for (const seg of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    } catch (error) {
      throw new Error(`Invalid BASE_PATH "${cleaned}": malformed percent-encoding`, {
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
        `Invalid BASE_PATH "${cleaned}": dot, empty, or traversal path segments are not allowed`,
      )
    }
    const preEscaped = decoded
      .replace(/%/g, '%25')
      .replace(/ /g, '%20')
      .replace(/\?/g, '%3F')
      .replace(/#/g, '%23')
    encodedSegments.push(new URL(`http://example.invalid/${preEscaped}`).pathname.slice(1))
  }
  return `/${encodedSegments.join('/')}/`
}

/**
 * Resolve the output or serve directory for `basePath`, enforcing that a mounted subpath
 * always stays strictly inside `rootDir`.
 *
 * @param rootDir - Base output or staging root directory.
 * @param basePath - Configured base path (normalized via {@link normalizeBasePath}).
 * @param mountBasePath - When true and `basePath` is non-root, append the decoded subpath segments.
 * @returns Canonical resolved output directory.
 */
export function resolveMountedDir(
  rootDir: string,
  basePath: string,
  mountBasePath: boolean,
): string {
  const canonicalRoot = resolve(rootDir)
  const normalizedBase = normalizeBasePath(basePath)
  if (!mountBasePath || normalizedBase === '/') return canonicalRoot
  const decodedSegments = normalizedBase
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((seg) => decodeURIComponent(seg))
  const mounted = resolve(canonicalRoot, ...decodedSegments)
  if (mounted !== canonicalRoot && !mounted.startsWith(`${canonicalRoot}${sep}`)) {
    throw new Error(`Mounted base path "${normalizedBase}" escapes root "${canonicalRoot}"`)
  }
  return mounted
}
