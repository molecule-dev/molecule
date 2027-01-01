/**
 * Reusable publication assertion helpers for static-site builds and test suites:
 * links, mounted assets, output ownership, draft exclusion, and unchanged source files.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

import { collectHtmlInfo } from './html.js'
import { normalizeBasePath, resolveMountedDir } from './paths.js'
import { collectConfiguredSecrets, redactSecrets, sanitizePathForError } from './secret-scan.js'
import type {
  AssertDraftsExcludedOptions,
  AssertMountedAssetsOptions,
  AssertNoLocalDeploymentUrlsOptions,
  AssertOutputOwnershipOptions,
  AssertPublishedLinksOptions,
  AssertPublishedSiteOptions,
  ConfiguredSecret,
  MountedAssetsAssertionResult,
  ParsedHtmlInfo,
  PublishedSiteAssertionSummary,
  PublishedSiteCheckResult,
  PublishedSiteVerificationFailure,
  PublishedSiteVerificationResult,
  SnapshotSourcesOptions,
  SourceSnapshot,
  VerifyPublishedSiteOptions,
} from './types.js'
import { verifyHtmlDeploymentUrls, verifyHtmlUniqueIds, verifyStagedOutput } from './verify.js'

const HTML_FILE_RE = /\.html?$/i

const DEFAULT_SNAPSHOT_IGNORE: readonly string[] = ['node_modules', '.git', 'dist', '.dist-*']

/** Check whether a directory entry name matches a literal name or trailing-wildcard pattern. */
function matchesIgnorePattern(entryName: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1)
      if (entryName.startsWith(prefix)) return true
    } else if (entryName === pattern) {
      return true
    }
  }
  return false
}

/** Assert that `dirPath` exists as a real non-symlink directory and return its canonical path. */
async function assertRealDirectory(
  dirPath: string,
  label: string,
  secrets: readonly ConfiguredSecret[],
): Promise<string> {
  const normalized = resolve(dirPath)
  let st
  try {
    st = await lstat(normalized)
  } catch (error) {
    throw new Error(
      redactSecrets(`Missing ${label}: ${sanitizePathForError(normalized, secrets)}`, secrets),
      { cause: error },
    )
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      redactSecrets(
        `Refusing symlinked ${label}: ${sanitizePathForError(normalized, secrets)}`,
        secrets,
      ),
    )
  }
  if (!st.isDirectory()) {
    throw new Error(
      redactSecrets(
        `${label} is not a directory: ${sanitizePathForError(normalized, secrets)}`,
        secrets,
      ),
    )
  }
  return realpath(normalized)
}

/** Escape regex metacharacters inside a literal string. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalize a caller-provided relative path and ensure it remains strictly inside `rootDir`. */
function resolveContainedRelativePath(
  rootDir: string,
  relPath: string,
  label: string,
  secrets: readonly ConfiguredSecret[],
): { normalized: string; fullPath: string } {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const canonicalRoot = resolve(rootDir)
  const fullPath = resolve(canonicalRoot, normalized)
  if (!normalized || fullPath === canonicalRoot || !fullPath.startsWith(`${canonicalRoot}${sep}`)) {
    throw new Error(
      redactSecrets(
        `${label} path escapes root directory: ${sanitizePathForError(relPath, secrets)}`,
        secrets,
      ),
    )
  }
  return { normalized, fullPath }
}

/**
 * Verify all published HTML documents, local links, fragments, assets, embedded resources,
 * symlinks, and configured secrets in a built static output directory.
 *
 * @param outDir - Published output directory (for example `dist`).
 * @param options - Base path, site URL, mount flag, and secret-scanning options.
 * @returns Total count of verified regular files.
 */
export async function assertPublishedLinks(
  outDir: string,
  options: AssertPublishedLinksOptions = {},
): Promise<number> {
  const resolvedOutDir = resolve(outDir)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const emitRoot = resolveMountedDir(resolvedOutDir, basePath, mountBasePath)
  const publishRoot = options.publishRoot ? resolve(options.publishRoot) : resolvedOutDir
  return verifyStagedOutput(emitRoot, {
    basePath,
    siteUrl: options.siteUrl,
    publishRoot,
    env: options.env,
    allowLocalDeploymentUrls: options.allowLocalDeploymentUrls,
    allowDuplicateIds: options.allowDuplicateIds,
  })
}

/**
 * Parse every emitted HTML file under `outDir` with {@link collectHtmlInfo} and assert that no
 * active deployment URL attribute (`href`, `src`, `srcset`, `action`, `formaction`, `canonical`,
 * `og:url`, `<base href>`, etc.) points at a local/loopback host (`localhost`, `127.0.0.1`,
 * `[::1]`, `0.0.0.0`).
 *
 * Authored prose inside `<p>`/`<code>`/`<pre>`, HTML comments, inert `<template>` trees, and
 * non-HTML files such as published transcripts mentioning `localhost` remain valid.
 *
 * @param outDir - Published output directory (for example `dist`).
 * @param options - Base path, mount flag, and secret-redaction options.
 * @returns Count of verified HTML documents.
 */
export async function assertNoLocalDeploymentUrls(
  outDir: string,
  options: AssertNoLocalDeploymentUrlsOptions = {},
): Promise<number> {
  const secrets = collectConfiguredSecrets(options.env)
  const canonicalOutDir = await assertRealDirectory(outDir, 'published output directory', secrets)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const emitTarget = resolveMountedDir(canonicalOutDir, basePath, mountBasePath)
  const canonicalEmitRoot = await assertRealDirectory(
    emitTarget,
    mountBasePath && basePath !== '/'
      ? `mounted output directory for "${basePath}"`
      : 'output root',
    secrets,
  )
  if (
    canonicalEmitRoot !== canonicalOutDir &&
    !canonicalEmitRoot.startsWith(`${canonicalOutDir}${sep}`)
  ) {
    throw new Error(
      redactSecrets(
        `Mounted output directory escapes output root: ${sanitizePathForError(emitTarget, secrets)}`,
        secrets,
      ),
    )
  }

  let htmlCount = 0
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const relPath = relative(canonicalEmitRoot, fullPath).split(sep).join('/')
      const safeRel = sanitizePathForError(relPath, secrets)
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(redactSecrets(`Refusing symlink in static output: ${safeRel}`, secrets))
      }
      const realEntry = await realpath(fullPath)
      if (realEntry !== canonicalEmitRoot && !realEntry.startsWith(`${canonicalEmitRoot}${sep}`)) {
        throw new Error(
          redactSecrets(`Static output path escapes output directory: ${safeRel}`, secrets),
        )
      }
      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile() || !HTML_FILE_RE.test(entry.name)) continue
      htmlCount += 1
      const html = await readFile(fullPath, 'utf8')
      const info = collectHtmlInfo(html)
      verifyHtmlDeploymentUrls(safeRel, info.deploymentUrls, secrets)
    }
  }
  await walk(canonicalEmitRoot)
  return htmlCount
}

/**
 * Assert that the expected mounted directory and required asset files exist as regular,
 * non-symlink files inside `outDir`, and that no forbidden unmounted copies leaked to the root.
 *
 * @param outDir - Published output directory.
 * @param options - Base path, mount flag, required files, and root-leak assertions.
 * @returns Canonical `emitRoot` and list of normalized verified relative file paths.
 */
export async function assertMountedAssets(
  outDir: string,
  options: AssertMountedAssetsOptions = {},
): Promise<MountedAssetsAssertionResult> {
  const secrets = collectConfiguredSecrets(options.env)
  const canonicalOutDir = await assertRealDirectory(outDir, 'published output directory', secrets)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const emitTarget = resolveMountedDir(canonicalOutDir, basePath, mountBasePath)
  const canonicalEmitRoot = await assertRealDirectory(
    emitTarget,
    mountBasePath && basePath !== '/'
      ? `mounted output directory for "${basePath}"`
      : 'output root',
    secrets,
  )
  if (
    canonicalEmitRoot !== canonicalOutDir &&
    !canonicalEmitRoot.startsWith(`${canonicalOutDir}${sep}`)
  ) {
    throw new Error(
      redactSecrets(
        `Mounted output directory escapes output root: ${sanitizePathForError(emitTarget, secrets)}`,
        secrets,
      ),
    )
  }

  const verifiedFiles: string[] = []
  for (const relPath of options.requiredFiles ?? []) {
    const { normalized, fullPath } = resolveContainedRelativePath(
      canonicalEmitRoot,
      relPath,
      'Required asset',
      secrets,
    )
    const safeRel = sanitizePathForError(normalized, secrets)
    let st
    try {
      st = await lstat(fullPath)
    } catch (error) {
      throw new Error(
        redactSecrets(`Missing required published asset under "${basePath}": ${safeRel}`, secrets),
        { cause: error },
      )
    }
    if (st.isSymbolicLink()) {
      throw new Error(redactSecrets(`Refusing symlinked published asset: ${safeRel}`, secrets))
    }
    if (!st.isFile()) {
      throw new Error(
        redactSecrets(`Expected regular file for published asset: ${safeRel}`, secrets),
      )
    }
    const realEntry = await realpath(fullPath)
    if (realEntry !== canonicalEmitRoot && !realEntry.startsWith(`${canonicalEmitRoot}${sep}`)) {
      throw new Error(
        redactSecrets(`Published asset escapes mounted output directory: ${safeRel}`, secrets),
      )
    }
    if (options.requireNonEmpty && st.size === 0) {
      throw new Error(redactSecrets(`Required published asset is empty: ${safeRel}`, secrets))
    }
    verifiedFiles.push(normalized)
  }

  if (mountBasePath && basePath !== '/') {
    const rootPathsToForbid = new Set<string>(options.forbiddenAtRoot ?? [])
    if (options.forbidRequiredAtRoot !== false) {
      for (const relPath of verifiedFiles) rootPathsToForbid.add(relPath)
    }
    for (const relPath of rootPathsToForbid) {
      const { normalized, fullPath } = resolveContainedRelativePath(
        canonicalOutDir,
        relPath,
        'Forbidden root asset',
        secrets,
      )
      try {
        const st = await lstat(fullPath)
        // When forbidRequiredAtRoot checks a required file whose path happens to share a directory
        // prefix with the mount itself, only flag regular files/symlinks unless explicitly listed.
        const explicitlyForbidden = (options.forbiddenAtRoot ?? []).some(
          (entry) => entry.replace(/\\/g, '/').replace(/^\/+/, '') === normalized,
        )
        if (explicitlyForbidden || st.isFile() || st.isSymbolicLink()) {
          throw new Error(
            redactSecrets(
              `Unexpected unmounted asset at output root (expected under "${basePath}"): ${sanitizePathForError(normalized, secrets)}`,
              secrets,
            ),
          )
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
  }

  return { emitRoot: canonicalEmitRoot, verifiedFiles }
}

/** Verify filesystem mounted-subpath directory ownership under `outDir`, returning canonical `outDir`. */
async function assertMountedDirectoryOwnership(
  outDir: string,
  options: {
    basePath: string
    mountBasePath: boolean
    allowedRootEntries?: readonly string[]
    secrets: readonly ConfiguredSecret[]
  },
): Promise<string> {
  const { basePath, mountBasePath, allowedRootEntries, secrets } = options
  const canonicalOutDir = await assertRealDirectory(outDir, 'published output directory', secrets)

  if (mountBasePath && basePath !== '/') {
    const decodedSegments = basePath
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .map((seg) => decodeURIComponent(seg))
    const allowedRoot = new Set(allowedRootEntries ?? [])

    let currentDir = canonicalOutDir
    for (let depth = 0; depth < decodedSegments.length; depth++) {
      const expectedSegment = decodedSegments[depth]!
      const entries = await readdir(currentDir, { withFileTypes: true })
      let foundExpected = false
      for (const entry of entries) {
        if (entry.name === expectedSegment) {
          foundExpected = true
          continue
        }
        if (depth === 0 && allowedRoot.has(entry.name)) {
          continue
        }
        const strayRel = relative(canonicalOutDir, join(currentDir, entry.name))
          .split(sep)
          .join('/')
        throw new Error(
          redactSecrets(
            `Unexpected output outside mounted basePath "${basePath}": ${sanitizePathForError(strayRel, secrets)}`,
            secrets,
          ),
        )
      }
      if (!foundExpected) {
        throw new Error(
          redactSecrets(
            `Missing mounted output directory segment "${expectedSegment}" for basePath "${basePath}"`,
            secrets,
          ),
        )
      }
      currentDir = await assertRealDirectory(
        join(currentDir, expectedSegment),
        `mounted directory segment "${expectedSegment}"`,
        secrets,
      )
    }
  }

  return canonicalOutDir
}

/**
 * Assert both filesystem and URL ownership for a published static site:
 *
 * - When `mountBasePath` is true with a non-root `basePath`, every intermediate directory along
 *   the mount prefix must contain only the next mount segment (plus `allowedRootEntries` at the
 *   top level of `outDir`), with no symlinks or stray sibling outputs.
 * - Runs {@link verifyStagedOutput} over the mounted root and whole `outDir` to enforce URL
 *   ownership (allowing parent-domain absolute `<a>` links while rejecting same-origin embedded
 *   resources, assets, root-relative paths, or traversal escaping `basePath`).
 *
 * @param outDir - Published output directory.
 * @param options - Base path, mount flag, site URL, allowed root entries, and secret env options.
 * @returns Total count of verified regular files.
 */
export async function assertOutputOwnership(
  outDir: string,
  options: AssertOutputOwnershipOptions = {},
): Promise<number> {
  const secrets = collectConfiguredSecrets(options.env)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const canonicalOutDir = await assertMountedDirectoryOwnership(outDir, {
    basePath,
    mountBasePath,
    allowedRootEntries: options.allowedRootEntries,
    secrets,
  })

  return assertPublishedLinks(canonicalOutDir, {
    basePath,
    siteUrl: options.siteUrl,
    mountBasePath,
    publishRoot: canonicalOutDir,
    env: options.env,
    allowLocalDeploymentUrls: options.allowLocalDeploymentUrls,
    allowDuplicateIds: options.allowDuplicateIds,
  })
}

/**
 * Assert that draft slugs, draft output paths, and forbidden draft substrings never leaked into
 * any file path or file body inside `outDir`.
 *
 * @param outDir - Published output directory.
 * @param options - Draft slugs, forbidden paths, forbidden substrings, and mount options.
 */
export async function assertDraftsExcluded(
  outDir: string,
  options: AssertDraftsExcludedOptions,
): Promise<void> {
  const secrets = collectConfiguredSecrets(options.env)
  const canonicalOutDir = await assertRealDirectory(outDir, 'published output directory', secrets)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const emitRoot = resolveMountedDir(canonicalOutDir, basePath, mountBasePath)

  const draftSlugs = (options.draftSlugs ?? []).map((slug) => slug.trim())
  for (const slug of draftSlugs) {
    if (!slug) {
      throw new Error('draftSlugs entries must be non-empty strings')
    }
  }
  const forbiddenSubstrings = options.forbiddenSubstrings ?? []
  for (const sub of forbiddenSubstrings) {
    if (!sub) {
      throw new Error('forbiddenSubstrings entries must be non-empty strings')
    }
  }

  for (const relPath of options.forbiddenPaths ?? []) {
    const { normalized, fullPath } = resolveContainedRelativePath(
      emitRoot,
      relPath,
      'Forbidden draft',
      secrets,
    )
    try {
      await lstat(fullPath)
      throw new Error(
        redactSecrets(
          `Forbidden draft output path exists: ${sanitizePathForError(normalized, secrets)}`,
          secrets,
        ),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }

  const slugChecks = draftSlugs.map((slug) => {
    const encoded = encodeURIComponent(slug)
    const variants = encoded === slug ? [slug] : [slug, encoded]
    const pathNames = new Set<string>()
    const contentPatterns: RegExp[] = []
    for (const v of variants) {
      pathNames.add(v)
      pathNames.add(`${v}.html`)
      pathNames.add(`${v}.htm`)
      pathNames.add(`${v}.md`)
      const escaped = escapeRegExp(v)
      contentPatterns.push(new RegExp(`/${escaped}(?:/|\\.(?:html?|md)(?=[?"'#\\s<>)]|$))`))
    }
    contentPatterns.push(new RegExp(`"slug"\\s*:\\s*"${escapeRegExp(slug)}"`))
    return { slug, pathNames, contentPatterns }
  })

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const relPath = relative(canonicalOutDir, fullPath).split(sep).join('/')
      const safeRel = sanitizePathForError(relPath, secrets)
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(redactSecrets(`Refusing symlink in static output: ${safeRel}`, secrets))
      }
      const realEntry = await realpath(fullPath)
      if (realEntry !== canonicalOutDir && !realEntry.startsWith(`${canonicalOutDir}${sep}`)) {
        throw new Error(
          redactSecrets(`Static output path escapes output directory: ${safeRel}`, secrets),
        )
      }

      for (const check of slugChecks) {
        if (check.pathNames.has(entry.name)) {
          throw new Error(
            redactSecrets(
              `Draft slug "${check.slug}" leaked into published output path: ${safeRel}`,
              secrets,
            ),
          )
        }
      }

      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile()) continue

      if (slugChecks.length === 0 && forbiddenSubstrings.length === 0) continue
      const text = await readFile(fullPath, 'utf8')
      for (const check of slugChecks) {
        if (check.contentPatterns.some((pattern) => pattern.test(text))) {
          throw new Error(
            redactSecrets(
              `Draft slug "${check.slug}" referenced in published output: ${safeRel}`,
              secrets,
            ),
          )
        }
      }
      for (const forbidden of forbiddenSubstrings) {
        if (text.includes(forbidden)) {
          throw new Error(
            redactSecrets(
              `Forbidden draft content "${forbidden}" leaked into published output: ${safeRel}`,
              secrets,
            ),
          )
        }
      }
    }
  }
  await walk(canonicalOutDir)
}

/**
 * Capture a SHA-256 content snapshot of every file under `rootDir` before running a build so tests
 * can prove with {@link assertSourceFilesUnchanged} that the build never mutated source files.
 *
 * @param rootDir - Directory tree to snapshot (for example `posts/` or project source root).
 * @param options - Optional ignore patterns (defaults to `['node_modules', '.git', 'dist', '.dist-*']`).
 * @returns Immutable snapshot of relative paths to content hashes.
 */
export async function snapshotSourceFiles(
  rootDir: string,
  options: SnapshotSourcesOptions = {},
): Promise<SourceSnapshot> {
  const secrets = collectConfiguredSecrets()
  const canonicalRoot = await assertRealDirectory(rootDir, 'source root directory', secrets)
  const ignore = options.ignore ? [...options.ignore] : [...DEFAULT_SNAPSHOT_IGNORE]
  const files = new Map<string, string>()

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (matchesIgnorePattern(entry.name, ignore)) continue
      const fullPath = join(dir, entry.name)
      const relPath = relative(canonicalRoot, fullPath).split(sep).join('/')
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        const target = await readlink(fullPath)
        files.set(relPath, `symlink:${target}`)
        continue
      }
      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile()) continue
      const buf = await readFile(fullPath)
      files.set(relPath, createHash('sha256').update(buf).digest('hex'))
    }
  }
  await walk(canonicalRoot)
  return { rootDir: canonicalRoot, ignore, files }
}

/**
 * Assert that no files under `before.rootDir` were added, removed, or modified since
 * {@link snapshotSourceFiles} was called.
 *
 * @param before - Snapshot captured before running the build or generator.
 * @param options - Optional ignore override (defaults to `before.ignore`).
 */
export async function assertSourceFilesUnchanged(
  before: SourceSnapshot,
  options?: SnapshotSourcesOptions,
): Promise<void> {
  const after = await snapshotSourceFiles(before.rootDir, {
    ignore: options?.ignore ?? before.ignore,
  })
  const added: string[] = []
  const removed: string[] = []
  const modified: string[] = []

  for (const [relPath, beforeHash] of before.files) {
    const afterHash = after.files.get(relPath)
    if (afterHash === undefined) {
      removed.push(relPath)
    } else if (afterHash !== beforeHash) {
      modified.push(relPath)
    }
  }
  for (const relPath of after.files.keys()) {
    if (!before.files.has(relPath)) {
      added.push(relPath)
    }
  }

  if (added.length === 0 && removed.length === 0 && modified.length === 0) return

  const parts: string[] = []
  if (added.length > 0) parts.push(`added [${added.sort().join(', ')}]`)
  if (removed.length > 0) parts.push(`removed [${removed.sort().join(', ')}]`)
  if (modified.length > 0) parts.push(`modified [${modified.sort().join(', ')}]`)
  throw new Error(`Source files changed under ${before.rootDir}: ${parts.join('; ')}`)
}

/** Walk `outDir` once to count regular files and parse active HTML documents under `emitRoot`. */
async function collectPublishedHtmlDocuments(
  outDir: string,
  basePath: string,
  mountBasePath: boolean,
  secrets: readonly ConfiguredSecret[],
): Promise<{
  canonicalOutDir: string
  canonicalEmitRoot: string
  fileCount: number
  htmlDocs: Array<{ relPath: string; info: ParsedHtmlInfo }>
}> {
  const canonicalOutDir = await assertRealDirectory(outDir, 'published output directory', secrets)
  const emitTarget = resolveMountedDir(canonicalOutDir, basePath, mountBasePath)
  const canonicalEmitRoot = await assertRealDirectory(
    emitTarget,
    mountBasePath && basePath !== '/'
      ? `mounted output directory for "${basePath}"`
      : 'output root',
    secrets,
  )
  if (
    canonicalEmitRoot !== canonicalOutDir &&
    !canonicalEmitRoot.startsWith(`${canonicalOutDir}${sep}`)
  ) {
    throw new Error(
      redactSecrets(
        `Mounted output directory escapes output root: ${sanitizePathForError(emitTarget, secrets)}`,
        secrets,
      ),
    )
  }

  let fileCount = 0
  const htmlDocs: Array<{ relPath: string; info: ParsedHtmlInfo }> = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const publishRel = relative(canonicalOutDir, fullPath).split(sep).join('/')
      const safePublishRel = sanitizePathForError(publishRel, secrets)
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(
          redactSecrets(`Refusing symlink in static output: ${safePublishRel}`, secrets),
        )
      }
      const realEntry = await realpath(fullPath)
      if (realEntry !== canonicalOutDir && !realEntry.startsWith(`${canonicalOutDir}${sep}`)) {
        throw new Error(
          redactSecrets(`Static output path escapes output directory: ${safePublishRel}`, secrets),
        )
      }
      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile()) continue
      fileCount += 1
      const insideEmitRoot =
        canonicalEmitRoot === canonicalOutDir || fullPath.startsWith(`${canonicalEmitRoot}${sep}`)
      if (insideEmitRoot && HTML_FILE_RE.test(entry.name)) {
        const emitRel = sanitizePathForError(
          relative(canonicalEmitRoot, fullPath).split(sep).join('/'),
          secrets,
        )
        const html = await readFile(fullPath, 'utf8')
        htmlDocs.push({ relPath: emitRel, info: collectHtmlInfo(html) })
      }
    }
  }
  await walk(canonicalOutDir)
  return { canonicalOutDir, canonicalEmitRoot, fileCount, htmlDocs }
}

/**
 * Run all publication checks (`sources`, `assets`, `ownership`, `links`, `deploymentUrls`,
 * `uniqueIds`, `drafts`, and optional `policies`) into one inspectable result without aborting
 * on the first failure.
 *
 * @param outDir - Published output directory.
 * @param options - Verification options and optional custom policy checks.
 * @returns Full per-check status map and all collected failures.
 */
export async function verifyPublishedSite(
  outDir: string,
  options: VerifyPublishedSiteOptions = {},
): Promise<PublishedSiteVerificationResult> {
  const secrets = collectConfiguredSecrets(options.env)
  const resolvedOutDir = resolve(outDir)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  const failures: PublishedSiteVerificationFailure[] = []
  const formatErr = (error: unknown): string =>
    redactSecrets(error instanceof Error ? error.message : String(error), secrets)

  const snapshots = [
    ...(options.sourceSnapshot ? [options.sourceSnapshot] : []),
    ...(options.sourceSnapshots ?? []),
  ]
  let sources: PublishedSiteCheckResult
  if (snapshots.length === 0) {
    sources = { status: 'skipped' }
  } else {
    const errors: string[] = []
    for (const snapshot of snapshots) {
      try {
        await assertSourceFilesUnchanged(snapshot)
      } catch (error) {
        const message = formatErr(error)
        errors.push(message)
        failures.push({ check: 'sources', message })
      }
    }
    sources =
      errors.length === 0 ? { status: 'pass' } : { status: 'fail', error: errors.join('; ') }
  }

  let emitRoot = resolveMountedDir(resolvedOutDir, basePath, mountBasePath)
  let verifiedRequiredFiles: string[] = []
  let assets: PublishedSiteCheckResult
  try {
    const mounted = await assertMountedAssets(resolvedOutDir, {
      basePath,
      mountBasePath,
      requiredFiles: options.requiredFiles,
      requireNonEmpty: options.requireNonEmpty,
      forbiddenAtRoot: options.forbiddenAtRoot,
      forbidRequiredAtRoot: options.forbidRequiredAtRoot,
      env: options.env,
    })
    emitRoot = mounted.emitRoot
    verifiedRequiredFiles = mounted.verifiedFiles
    assets = { status: 'pass' }
  } catch (error) {
    const message = formatErr(error)
    assets = { status: 'fail', error: message }
    failures.push({ check: 'assets', message })
  }

  let canonicalOutDir = resolvedOutDir
  let ownership: PublishedSiteCheckResult
  try {
    canonicalOutDir = await assertMountedDirectoryOwnership(resolvedOutDir, {
      basePath,
      mountBasePath,
      allowedRootEntries: options.allowedRootEntries,
      secrets,
    })
    ownership = { status: 'pass' }
  } catch (error) {
    const message = formatErr(error)
    ownership = { status: 'fail', error: message }
    failures.push({ check: 'ownership', message })
  }

  let fileCount = 0
  let links: PublishedSiteCheckResult
  try {
    fileCount = await assertPublishedLinks(resolvedOutDir, {
      basePath,
      siteUrl: options.siteUrl,
      mountBasePath,
      publishRoot: resolvedOutDir,
      env: options.env,
      allowLocalDeploymentUrls: true,
      allowDuplicateIds: true,
    })
    links = { status: 'pass' }
  } catch (error) {
    const message = formatErr(error)
    links = { status: 'fail', error: message }
    failures.push({ check: 'links', message })
  }

  let htmlFileCount = 0
  let htmlDocs: Array<{ relPath: string; info: ParsedHtmlInfo }> = []
  let htmlWalkError: string | undefined
  try {
    const collected = await collectPublishedHtmlDocuments(
      resolvedOutDir,
      basePath,
      mountBasePath,
      secrets,
    )
    canonicalOutDir = collected.canonicalOutDir
    emitRoot = collected.canonicalEmitRoot
    if (fileCount === 0) fileCount = collected.fileCount
    htmlDocs = collected.htmlDocs
    htmlFileCount = collected.htmlDocs.length
  } catch (error) {
    htmlWalkError = formatErr(error)
  }

  if (
    htmlWalkError === undefined &&
    options.allowEmptyOutput !== true &&
    assets.status === 'pass'
  ) {
    if (fileCount === 0) {
      const message = redactSecrets(
        `Published output directory is empty (0 files emitted): ${sanitizePathForError(emitRoot, secrets)}`,
        secrets,
      )
      assets = { status: 'fail', error: message }
      failures.push({ check: 'assets', message })
    } else if (htmlFileCount === 0 && options.allowNoHtml !== true) {
      const message = redactSecrets(
        `Published output directory contains no HTML documents: ${sanitizePathForError(emitRoot, secrets)}`,
        secrets,
      )
      assets = { status: 'fail', error: message }
      failures.push({ check: 'assets', message })
    }
  }

  let deploymentUrls: PublishedSiteCheckResult
  if (options.allowLocalDeploymentUrls === true) {
    deploymentUrls = { status: 'skipped' }
  } else if (htmlWalkError !== undefined) {
    deploymentUrls = { status: 'fail', error: htmlWalkError }
    failures.push({ check: 'deploymentUrls', message: htmlWalkError })
  } else {
    const errors: string[] = []
    for (const doc of htmlDocs) {
      try {
        verifyHtmlDeploymentUrls(doc.relPath, doc.info.deploymentUrls, secrets)
      } catch (error) {
        const message = formatErr(error)
        errors.push(message)
        failures.push({ check: 'deploymentUrls', message })
      }
    }
    deploymentUrls =
      errors.length === 0 ? { status: 'pass' } : { status: 'fail', error: errors.join('; ') }
  }

  let uniqueIds: PublishedSiteCheckResult
  if (options.allowDuplicateIds === true) {
    uniqueIds = { status: 'skipped' }
  } else if (htmlWalkError !== undefined) {
    uniqueIds = { status: 'fail', error: htmlWalkError }
    failures.push({ check: 'uniqueIds', message: htmlWalkError })
  } else {
    const errors: string[] = []
    for (const doc of htmlDocs) {
      try {
        verifyHtmlUniqueIds(doc.relPath, doc.info.duplicateIds, secrets)
      } catch (error) {
        const message = formatErr(error)
        errors.push(message)
        failures.push({ check: 'uniqueIds', message })
      }
    }
    uniqueIds =
      errors.length === 0 ? { status: 'pass' } : { status: 'fail', error: errors.join('; ') }
  }

  let drafts: PublishedSiteCheckResult
  if (
    (options.draftSlugs && options.draftSlugs.length > 0) ||
    (options.forbiddenSubstrings && options.forbiddenSubstrings.length > 0) ||
    (options.forbiddenPaths && options.forbiddenPaths.length > 0)
  ) {
    try {
      await assertDraftsExcluded(resolvedOutDir, {
        basePath,
        mountBasePath,
        draftSlugs: options.draftSlugs,
        forbiddenSubstrings: options.forbiddenSubstrings,
        forbiddenPaths: options.forbiddenPaths,
        env: options.env,
      })
      drafts = { status: 'pass' }
    } catch (error) {
      const message = formatErr(error)
      drafts = { status: 'fail', error: message }
      failures.push({ check: 'drafts', message })
    }
  } else {
    drafts = { status: 'skipped' }
  }

  const policies: Array<PublishedSiteCheckResult & { readonly name: string }> = []
  const policyCtx = { outDir: canonicalOutDir, emitRoot, basePath, mountBasePath }
  for (const policy of options.policies ?? []) {
    try {
      await policy.run(policyCtx)
      policies.push({ name: policy.name, status: 'pass' })
    } catch (error) {
      const message = formatErr(error)
      policies.push({ name: policy.name, status: 'fail', error: message })
      failures.push({ check: 'policy', policy: policy.name, message })
    }
  }

  const result: PublishedSiteVerificationResult = {
    ok: failures.length === 0,
    outDir: canonicalOutDir,
    emitRoot,
    basePath,
    mountBasePath,
    fileCount,
    htmlFileCount,
    verifiedRequiredFiles,
    checks: {
      sources,
      assets,
      ownership,
      links,
      deploymentUrls,
      uniqueIds,
      drafts,
      policies,
    },
    failures,
  }

  if (options.throwOnFailure === true && !result.ok) {
    const formatted =
      failures.length === 1
        ? failures[0]!.policy
          ? `Published site policy "${failures[0]!.policy}" failed: ${failures[0]!.message}`
          : failures[0]!.message
        : `Published site verification failed (${failures.length} issues):\n` +
          failures
            .map((f) => `- [${f.policy ? `policy:${f.policy}` : f.check}] ${f.message}`)
            .join('\n')
    throw new Error(redactSecrets(formatted, secrets))
  }

  return result
}

/**
 * Run all configured publication assertions against a built static site in one call via
 * {@link verifyPublishedSite}, throwing a redacted aggregated error when any check fails.
 *
 * @param outDir - Published output directory.
 * @param options - Combined publication assertion options and optional custom policies.
 * @returns Verified counts, emit root, confirmed required files, and per-check statuses.
 */
export async function assertPublishedSite(
  outDir: string,
  options: AssertPublishedSiteOptions = {},
): Promise<PublishedSiteAssertionSummary> {
  const result = await verifyPublishedSite(outDir, { ...options, throwOnFailure: true })
  return {
    ok: true,
    fileCount: result.fileCount,
    htmlFileCount: result.htmlFileCount,
    emitRoot: result.emitRoot,
    verifiedRequiredFiles: result.verifiedRequiredFiles,
    checks: result.checks,
  }
}
