/**
 * Staged output tree verification: containment, symlink rejection, secret scanning, empty HTML
 * detection, local link/asset/fragment checks, and mounted URL ownership enforcement.
 *
 * @module
 */

import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

import { collectHtmlInfo, isLocalDeploymentUrl } from './html.js'
import { normalizeBasePath } from './paths.js'
import {
  collectConfiguredSecrets,
  redactSecrets,
  safeDecodeUri,
  sanitizePathForError,
  sanitizeUrlForError,
  scanBufferForSecrets,
  scanPathForSecrets,
} from './secret-scan.js'
import type {
  ConfiguredSecret,
  HtmlDeploymentUrl,
  HtmlReference,
  ParsedHtmlInfo,
  VerifyStagedOutputOptions,
} from './types.js'

const HTML_FILE_RE = /\.html?$/i
const SYNTHETIC_LOCAL_ORIGIN = 'https://local.molecule.invalid'

/** Parse an optional configured site URL into a `URL`, returning null when absent or invalid. */
function parseOrigin(siteUrl?: string): URL | null {
  if (!siteUrl) return null
  try {
    return new URL(siteUrl)
  } catch (_error) {
    return null
  }
}

/** Strip WICG URL text-fragment directives (`:~:text=...`) to isolate the element anchor portion. */
function stripFragmentDirective(rawFragment: string): string {
  const directiveIdx = rawFragment.indexOf(':~:')
  return directiveIdx === -1 ? rawFragment : rawFragment.slice(0, directiveIdx)
}

/** Check whether a fragment is empty or the built-in HTML `#top` scroll target. */
function isBuiltInHtmlFragment(rawFragment: string): boolean {
  return rawFragment === '' || rawFragment.toLowerCase() === 'top'
}

/** Return true when `rawUrl` is an explicit absolute `http://` or `https://` URL with a host. */
function isExplicitHttpUrl(rawUrl: string): boolean {
  if (!/^https?:\/\/[^/\\]/i.test(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch (_error) {
    return false
  }
}

/** Strictly percent-decode a single path segment, rejecting embedded slash separators or malformed escapes. */
function decodePathSegmentStrict(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment)
    if (decoded.includes('/') || decoded.includes('\\')) return null
    return decoded
  } catch (_error) {
    return null
  }
}

/** Match a resolved pathname against a mounted non-root `canonicalBasePath` (exact or alternate percent-encoding). */
function matchMountedSubpath(
  resolvedPathname: string,
  canonicalBasePath: string,
  allowBaseNoSlash: boolean,
): { matched: boolean; exact: boolean; subPath: string } {
  const baseNoSlash = canonicalBasePath.replace(/\/+$/, '')
  if (resolvedPathname.startsWith(canonicalBasePath)) {
    return {
      matched: true,
      exact: true,
      subPath: resolvedPathname.slice(canonicalBasePath.length),
    }
  }
  if (allowBaseNoSlash && resolvedPathname === baseNoSlash) {
    return { matched: true, exact: true, subPath: '' }
  }
  // Also recognize alternate percent-encodings of the mounted subtree itself (for example
  // lowercase `%c3%a9` vs uppercase `%C3%A9` or `%64ocs`) so an absolute anchor cannot bypass
  // subtree verification.
  const baseSegments = baseNoSlash
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => decodePathSegmentStrict(seg))
  if (baseSegments.some((seg) => seg === null)) {
    return { matched: false, exact: false, subPath: '' }
  }
  const rawPathSegments = (
    resolvedPathname.startsWith('/') ? resolvedPathname.slice(1) : resolvedPathname
  ).split('/')
  if (rawPathSegments.length < baseSegments.length) {
    return { matched: false, exact: false, subPath: '' }
  }
  if (rawPathSegments.length === baseSegments.length && !allowBaseNoSlash) {
    return { matched: false, exact: false, subPath: '' }
  }
  for (let i = 0; i < baseSegments.length; i++) {
    const decoded = decodePathSegmentStrict(rawPathSegments[i]!)
    if (decoded === null || decoded !== baseSegments[i]) {
      return { matched: false, exact: false, subPath: '' }
    }
  }
  return {
    matched: true,
    exact: false,
    subPath: rawPathSegments.slice(baseSegments.length).join('/'),
  }
}

/**
 * Reject local/loopback deployment URLs (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`) inside
 * active HTML deployment attributes (`href`, `src`, `action`, `canonical`, `og:url`, etc.).
 *
 * Prose text, `<code>`/`<pre>` snippets, HTML comments, inert `<template>` trees, and non-HTML
 * artifacts such as published transcripts are never inspected here.
 *
 * @param relHtml - Sanitized relative HTML file path for error reporting.
 * @param deploymentUrls - Structured deployment URL attributes extracted by {@link collectHtmlInfo}.
 * @param secrets - Configured secrets used for diagnostic redaction.
 */
export function verifyHtmlDeploymentUrls(
  relHtml: string,
  deploymentUrls: readonly HtmlDeploymentUrl[],
  secrets: readonly ConfiguredSecret[],
): void {
  for (const entry of deploymentUrls) {
    if (!isLocalDeploymentUrl(entry.rawUrl)) continue
    let resolvedUrl: URL | undefined
    try {
      resolvedUrl = new URL(entry.rawUrl, 'https://deployment-check.invalid')
    } catch (_error) {
      resolvedUrl = undefined
    }
    const safeUrl = sanitizeUrlForError(entry.rawUrl, secrets, { resolvedUrl })
    throw new Error(
      redactSecrets(
        `Local deployment URL in ${relHtml} (<${entry.tagName} ${entry.attribute}> ${entry.kind}): "${safeUrl}"`,
        secrets,
      ),
    )
  }
}

/**
 * Reject duplicate active HTML element `id` attributes within one HTML document.
 *
 * @param relHtml - Sanitized relative HTML file path for error reporting.
 * @param duplicateIds - Duplicate active `id` values from {@link collectHtmlInfo}.
 * @param secrets - Configured secrets used for diagnostic redaction.
 */
export function verifyHtmlUniqueIds(
  relHtml: string,
  duplicateIds: readonly string[],
  secrets: readonly ConfiguredSecret[],
): void {
  if (duplicateIds.length === 0) return
  const safeIds = duplicateIds.map((id) => `"${sanitizePathForError(id, secrets)}"`).join(', ')
  throw new Error(redactSecrets(`Duplicate HTML id in ${relHtml}: ${safeIds}`, secrets))
}

/** Verify all local and same-origin URL references collected from one staged HTML file. */
function verifyHtmlLocalRefs(
  canonicalRoot: string,
  htmlFullPath: string,
  refs: readonly HtmlReference[],
  baseHref: string | undefined,
  anchorsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  regularFiles: ReadonlySet<string>,
  indexFileInDir: ReadonlyMap<string, string>,
  basePath: string,
  siteOrigin: URL | null,
  secrets: readonly ConfiguredSecret[],
): void {
  const relHtmlRaw = relative(canonicalRoot, htmlFullPath).split(sep).join('/')
  const relHtml = sanitizePathForError(relHtmlRaw, secrets)
  const localOriginUrl = siteOrigin ?? new URL(SYNTHETIC_LOCAL_ORIGIN)
  const canonicalBasePath = new URL(basePath, localOriginUrl).pathname
  const encodedRelHtml = relHtmlRaw
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const docUrl = new URL(`${canonicalBasePath}${encodedRelHtml}`, localOriginUrl)
  let effectiveBaseUrl = docUrl
  if (baseHref) {
    try {
      effectiveBaseUrl = new URL(baseHref, docUrl)
    } catch (_error) {
      effectiveBaseUrl = docUrl
    }
  }
  const fail: (message: string) => never = (message: string): never => {
    throw new Error(redactSecrets(message, secrets))
  }
  for (const { kind, targetType, rawUrl } of refs) {
    if (!rawUrl) continue
    let resolved: URL
    try {
      resolved = new URL(rawUrl, effectiveBaseUrl)
    } catch (_error) {
      continue
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue
    if (resolved.origin !== localOriginUrl.origin) continue

    const isDocumentTarget = targetType === 'anchor' || targetType === 'embedded'
    const safeUrl = sanitizeUrlForError(rawUrl, secrets, { resolvedUrl: resolved })
    const rawFragment = resolved.hash ? resolved.hash.slice(1) : undefined
    const resolvedPathname = resolved.pathname

    if (targetType === 'asset' && resolvedPathname.endsWith('/')) {
      fail(`Broken local ${kind} in ${relHtml}: "${safeUrl}" (asset URL must reference a file)`)
    }

    let candidate: string
    if (canonicalBasePath !== '/') {
      const subpathMatch = matchMountedSubpath(
        resolvedPathname,
        canonicalBasePath,
        isDocumentTarget,
      )
      if (!subpathMatch.exact) {
        if (siteOrigin !== null && targetType === 'anchor' && isExplicitHttpUrl(rawUrl)) {
          // A mounted deployment owns only its configured basePath subtree; allow explicit
          // absolute HTTP(S) anchors targeting paths outside that subtree on the parent
          // domain as external navigation while still verifying targets inside the subtree.
          if (!subpathMatch.matched) continue
        } else {
          fail(
            `Broken local ${kind} in ${relHtml}: "${safeUrl}" is outside configured basePath "${basePath}"`,
          )
        }
      }
      candidate = resolve(canonicalRoot, safeDecodeUri(subpathMatch.subPath).replace(/^\/+/, ''))
    } else {
      candidate = resolve(canonicalRoot, safeDecodeUri(resolvedPathname).replace(/^\/+/, ''))
    }

    const insideStaging =
      candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${sep}`)
    if (!insideStaging) {
      fail(`Broken local ${kind} in ${relHtml}: "${safeUrl}" escapes staging directory`)
    }

    let resolvedTarget: string | undefined
    if (targetType === 'asset') {
      if (regularFiles.has(candidate)) resolvedTarget = candidate
    } else if (resolvedPathname.endsWith('/')) {
      resolvedTarget = indexFileInDir.get(candidate)
    } else {
      resolvedTarget = regularFiles.has(candidate) ? candidate : indexFileInDir.get(candidate)
    }

    if (!resolvedTarget) {
      fail(`Broken local ${kind} in ${relHtml}: "${safeUrl}" (target not found in staged output)`)
    }

    if (rawFragment && HTML_FILE_RE.test(resolvedTarget)) {
      const targetFragment = stripFragmentDirective(rawFragment)
      if (!isBuiltInHtmlFragment(targetFragment)) {
        const targetAnchors = anchorsByFile.get(resolvedTarget)
        const decodedFrag = safeDecodeUri(targetFragment)
        if (!targetAnchors?.has(targetFragment) && !targetAnchors?.has(decodedFrag)) {
          const targetRel = sanitizePathForError(
            relative(canonicalRoot, resolvedTarget).split(sep).join('/'),
            secrets,
          )
          const safeUrlWithFragment = sanitizeUrlForError(rawUrl, secrets, {
            includeFragment: true,
            resolvedUrl: resolved,
          })
          fail(
            `Broken local ${kind} fragment in ${relHtml}: "${safeUrlWithFragment}" (target anchor not found in ${targetRel})`,
          )
        }
      }
    }
  }
}

/**
 * Verify a staged or published static output directory before or after publication.
 *
 * Pass 1 enforces directory containment and no-symlink rules, then scans every path and file
 * (including binary extensions and sibling files outside a mounted emit root) for leaked secrets
 * before emitting any HTML or URL diagnostics.
 *
 * Pass 2 validates non-empty HTML documents and verifies every local/same-origin link, image,
 * `srcset`, media element, script, stylesheet, `<iframe>`, `<object>`, `<base href>`, `basePath`
 * ownership boundary, and `#fragment` target.
 *
 * @param stagingDir - Emit root directory containing built HTML/assets (or mounted subpath inside `publishRoot`).
 * @param options - Verification options (`basePath`, `siteUrl`, `publishRoot`, `env`).
 * @returns Total count of regular files verified under `publishRoot`.
 */
export async function verifyStagedOutput(
  stagingDir: string,
  options: VerifyStagedOutputOptions = {},
): Promise<number> {
  const configuredSecrets = collectConfiguredSecrets(options.env)
  const assertRealDirRoot = async (dirPath: string, label: string): Promise<string> => {
    const normalized = resolve(dirPath)
    const rootStat = await lstat(normalized)
    if (rootStat.isSymbolicLink()) {
      throw new Error(
        redactSecrets(
          `Refusing symlinked ${label}: ${sanitizePathForError(normalized, configuredSecrets)}`,
          configuredSecrets,
        ),
      )
    }
    if (!rootStat.isDirectory()) {
      throw new Error(
        redactSecrets(
          `${label} is not a directory: ${sanitizePathForError(normalized, configuredSecrets)}`,
          configuredSecrets,
        ),
      )
    }
    return realpath(normalized)
  }

  const canonicalPublishRoot = await assertRealDirRoot(
    options.publishRoot ?? stagingDir,
    'staging root',
  )
  const canonicalRoot =
    options.publishRoot && resolve(options.publishRoot) !== resolve(stagingDir)
      ? await assertRealDirRoot(stagingDir, 'mounted staging root')
      : canonicalPublishRoot
  if (
    canonicalRoot !== canonicalPublishRoot &&
    !canonicalRoot.startsWith(`${canonicalPublishRoot}${sep}`)
  ) {
    throw new Error(
      redactSecrets(
        `Mounted staging root escapes publish root: ${sanitizePathForError(stagingDir, configuredSecrets)}`,
        configuredSecrets,
      ),
    )
  }

  const basePath = normalizeBasePath(options.basePath ?? '/')
  const siteOrigin = parseOrigin(options.siteUrl)
  const regularFiles = new Set<string>()
  const indexFileInDir = new Map<string, string>()
  const htmlFiles: Array<{ fullPath: string; relPath: string; text: string }> = []
  let fileCount = 0

  // Pass 1: enforce containment/no-symlinks and scan EVERY path and file across the entire
  // publish root (including siblings outside mounted emitRoot and binary extensions) for secrets
  // FIRST, before generating any empty-HTML or URL/link diagnostics.
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const publishRelPath = relative(canonicalPublishRoot, fullPath).split(sep).join('/')
      const safePublishRel = sanitizePathForError(publishRelPath, configuredSecrets)
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(
          redactSecrets(`Refusing symlink in static output: ${safePublishRel}`, configuredSecrets),
        )
      }
      const realEntry = await realpath(fullPath)
      if (
        realEntry !== canonicalPublishRoot &&
        !realEntry.startsWith(`${canonicalPublishRoot}${sep}`)
      ) {
        throw new Error(
          redactSecrets(
            `Static output path escapes staging directory: ${safePublishRel}`,
            configuredSecrets,
          ),
        )
      }
      scanPathForSecrets(publishRelPath, configuredSecrets)
      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile()) continue
      fileCount++
      const buf = await readFile(fullPath)
      const text = scanBufferForSecrets(buf, publishRelPath, configuredSecrets)
      const insideEmitRoot =
        canonicalRoot === canonicalPublishRoot || fullPath.startsWith(`${canonicalRoot}${sep}`)
      if (insideEmitRoot) {
        regularFiles.add(fullPath)
        if (entry.name === 'index.html' && !indexFileInDir.has(dir)) {
          indexFileInDir.set(dir, fullPath)
        }
        if (HTML_FILE_RE.test(entry.name)) {
          const emitRel = sanitizePathForError(
            relative(canonicalRoot, fullPath).split(sep).join('/'),
            configuredSecrets,
          )
          htmlFiles.push({ fullPath, relPath: emitRel, text })
        }
      }
    }
  }
  await walk(canonicalPublishRoot)

  // Pass 2: validate non-empty HTML, structured deployment URLs, and local links/assets/fragments.
  const parsedByFile = new Map<string, ParsedHtmlInfo>()
  const anchorsByFile = new Map<string, Set<string>>()
  for (const file of htmlFiles) {
    if (file.text.trim().length === 0) {
      throw new Error(redactSecrets(`Empty HTML output at ${file.relPath}`, configuredSecrets))
    }
    const info = collectHtmlInfo(file.text)
    parsedByFile.set(file.fullPath, info)
    anchorsByFile.set(file.fullPath, info.anchors)
  }
  for (const file of htmlFiles) {
    const info = parsedByFile.get(file.fullPath)!
    if (options.allowLocalDeploymentUrls !== true) {
      verifyHtmlDeploymentUrls(file.relPath, info.deploymentUrls, configuredSecrets)
    }
    if (options.allowDuplicateIds !== true) {
      verifyHtmlUniqueIds(file.relPath, info.duplicateIds, configuredSecrets)
    }
    verifyHtmlLocalRefs(
      canonicalRoot,
      file.fullPath,
      info.refs,
      info.baseHref,
      anchorsByFile,
      regularFiles,
      indexFileInDir,
      basePath,
      siteOrigin,
      configuredSecrets,
    )
  }
  return fileCount
}
