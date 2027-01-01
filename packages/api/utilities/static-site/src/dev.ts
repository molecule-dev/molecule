/**
 * Local static preview server, debounced serialized watch rebuild queue,
 * swap-retry asset serving, isolated SSE live reload, path-traversal and
 * symlink containment, and graceful `SIGTERM`/`SIGINT` drain.
 *
 * Exported from `@molecule/api-static-site/dev`.
 *
 * @module
 */

import { type ChildProcess, execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, type FSWatcher, watch } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'

import './browser-guard.js'

import { normalizeBasePath, resolveMountedDir } from '@molecule/api-static-verify'

import type { SiteConfig } from './types.js'

const DEFAULT_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const TRANSIENT_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EBUSY', 'ESTALE'])
const DEFAULT_SWAP_RETRY_ATTEMPTS = 6
const DEFAULT_SWAP_RETRY_DELAY_MS = 25
const DEFAULT_REBUILD_DEBOUNCE_MS = 120
const DEFAULT_SHUTDOWN_DRAIN_MS = 6_000
const DEFAULT_LIVE_RELOAD_PATH = '__molecule_reload'
const DEFAULT_PREVIEW_STATUS_PATH = '__molecule_preview_status'
const DEFAULT_CODE_POLL_INTERVAL_MS = 300
const DEFAULT_BUILD_SUBPROCESS_TIMEOUT_MS = 120_000
const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024

/** Rebuild lifecycle state reported by a running static preview server. */
export type StaticRebuildState = 'idle' | 'building' | 'succeeded' | 'failed'

/** Live preview freshness, build identity, and serving root snapshot. */
export interface StaticPreviewStatus {
  /** Unique identifier of the currently served completed build, or null before any build succeeds. */
  buildId: string | null
  /** Monotonic counter of completed successful builds in this server process. */
  buildSequence: number
  /** Deterministic digest of currently active watched source and content files on disk. */
  activeSourceRevision: string
  /** Source revision digest that produced the currently served completed build, or null. */
  completedBuildRevision: string | null
  /** True only when the last build succeeded (or matched initial static output) and matches activeSourceRevision. */
  isCurrent: boolean
  /** State of the latest build attempt. */
  rebuildStatus: StaticRebuildState
  /** ISO-8601 timestamp of the last successful build, or null. */
  lastBuiltAt: string | null
  /** Error message from the most recent failed rebuild (cleared on next success), or null. */
  lastBuildError: string | null
  /** Absolute directory currently served as the static site root. */
  servingRoot: string
  /** Normalized mounted base path (for example `'/'` or `'/blog/'`). */
  basePath: string
  /** Project root directory. */
  rootDir: string
  /** Process ID serving this preview. */
  pid: number
}

/** Explicit subprocess command specification for isolated fresh-code static builds. */
export interface BuildCommandSpec {
  /** Executable path or command name. */
  command: string
  /** Command arguments. */
  args?: readonly string[]
  /** Working directory (defaults to `site.rootDir`). */
  cwd?: string
  /** Environment overrides merged on top of `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Maximum build duration in milliseconds (default `120_000`). */
  timeoutMs?: number
}

/** Result returned by an isolated subprocess build execution. */
export interface IsolatedBuildResult {
  readonly mode: 'subprocess'
  readonly command: string
  readonly args: readonly string[]
  readonly output: string
}

/**
 * Returns `true` when a changed file under a code watch directory is a test,
 * declaration, or ignored build/cache artifact that should not trigger site rebuilds.
 *
 * @param changed - Changed file or directory path.
 * @param outDirAbs - Canonical output directory path.
 * @returns `true` if the path should be ignored by code watchers.
 */
export function isIgnoredCodeWatchPath(changed: string, outDirAbs: string): boolean {
  if (isIgnoredWatchPath(changed, outDirAbs)) return true
  const normalized = resolve(changed)
  const segments = normalized.split(sep)
  if (segments.some((segment) => segment === '__tests__' || segment === 'e2e')) return true
  const leaf = segments[segments.length - 1] ?? ''
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(leaf) || /\.d\.[cm]?ts$/i.test(leaf)
}

/**
 * Compute a deterministic content-aware digest over all non-ignored files in
 * `dirs`. Hashing file contents (capped at 2 MB per file, falling back to
 * `size:mtimeMs` for larger binaries) avoids same-millisecond mtime collisions.
 *
 * @param dirs - Directories to include in the revision digest.
 * @param outDirAbs - Canonical output directory to exclude.
 * @param ignorePredicate - Path filter (defaults to {@link isIgnoredWatchPath}).
 * @returns 16-character hexadecimal revision digest.
 */
export async function computeWatchSourceRevision(
  dirs: readonly string[],
  outDirAbs: string,
  ignorePredicate: (candidate: string, outDir: string) => boolean = isIgnoredWatchPath,
): Promise<string> {
  const uniqueRoots = [...new Set(dirs.map((d) => resolve(d)))].sort()
  const files: Array<{ key: string; abs: string }> = []

  const walk = async (rootDir: string, currentDir: string, depth: number): Promise<void> => {
    if (depth > 16) return
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (_err) {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name)
      if (ignorePredicate(fullPath, outDirAbs)) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(rootDir, fullPath, depth + 1)
      } else if (entry.isFile()) {
        const rel = relative(rootDir, fullPath).split(sep).join('/')
        files.push({ key: `${rootDir}::${rel}`, abs: fullPath })
      }
    }
  }

  for (const dir of uniqueRoots) {
    if (!existsSync(dir)) continue
    await walk(dir, dir, 0)
  }

  files.sort((a, b) => a.key.localeCompare(b.key))
  const hash = createHash('sha256')
  hash.update(`roots:${uniqueRoots.join('|')}\n`)
  for (const item of files) {
    hash.update(`file:${item.key}\0`)
    try {
      const info = await stat(item.abs)
      hash.update(`size:${info.size}\0`)
      if (info.size <= MAX_HASHED_FILE_BYTES) {
        const data = await readFile(item.abs)
        hash.update(data)
      } else {
        hash.update(`mtime:${Math.trunc(info.mtimeMs)}`)
      }
    } catch (_err) {
      hash.update('missing')
    }
    hash.update('\n')
  }
  return hash.digest('hex').slice(0, 16)
}

/**
 * Extract safe Node module-loader flags (such as tsx's `--require` and `--import`)
 * from `execArgv` so isolated child builds use the same runtime loader without
 * forwarding eval/print flags.
 *
 * @param execArgv - Process `execArgv` array.
 * @returns Filtered loader flags safe to pass to `execFile(process.execPath, ...)`.
 */
function extractRuntimeLoaderArgs(execArgv: readonly string[]): string[] {
  const out: string[] = []
  const valueFlags = new Set([
    '-r',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--conditions',
    '-C',
  ])
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!
    if (valueFlags.has(arg)) {
      const next = execArgv[i + 1]
      if (next !== undefined) {
        out.push(arg, next)
        i++
      }
      continue
    }
    if (
      arg.startsWith('--require=') ||
      arg.startsWith('--import=') ||
      arg.startsWith('--loader=') ||
      arg.startsWith('--experimental-loader=') ||
      arg.startsWith('--conditions=') ||
      arg === '--experimental-strip-types'
    ) {
      out.push(arg)
    }
  }
  return out
}

/**
 * Locate the nearest local `node_modules/.bin/tsx` binary walking upward from `startDirs`.
 *
 * @param startDirs - Candidate directories to walk upward from.
 * @returns Absolute path to `tsx`, or null when unavailable.
 */
function findNearestTsxBinary(startDirs: readonly string[]): string | null {
  const binName = process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
  const visited = new Set<string>()
  for (const start of startDirs) {
    let cur = resolve(start)
    while (!visited.has(cur)) {
      visited.add(cur)
      const candidate = join(cur, 'node_modules', '.bin', binName)
      if (existsSync(candidate)) return candidate
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return null
}

/**
 * Resolve how to spawn a fresh isolated process for `buildEntry` (supporting `.ts`/`.mts`
 * via active tsx loader flags, nearest `node_modules/.bin/tsx`, or native Node, and
 * `.js`/`.mjs`/`.cjs` directly via `process.execPath`).
 *
 * @param buildEntry - Path to the build entry module.
 * @param rootDir - Project root directory.
 * @returns Command and argument vector for `execFile`.
 */
export function resolveBuildEntryInvocation(
  buildEntry: string,
  rootDir: string,
): { command: string; args: string[] } {
  const absEntry = resolve(buildEntry)
  const isTs = /\.[cm]?tsx?$/i.test(absEntry)
  if (!isTs) {
    return { command: process.execPath, args: [absEntry] }
  }
  const loaderArgs = extractRuntimeLoaderArgs(process.execArgv)
  const hasTsLoader = loaderArgs.some((arg) => /\btsx\b|ts-node|loader/i.test(arg))
  if (hasTsLoader) {
    return { command: process.execPath, args: [...loaderArgs, absEntry] }
  }
  const tsxBin = findNearestTsxBinary([dirname(absEntry), rootDir, process.cwd()])
  if (tsxBin) {
    return { command: tsxBin, args: [absEntry] }
  }
  return { command: process.execPath, args: [...loaderArgs, absEntry] }
}

/**
 * Returns `true` for transient filesystem errors caused by an atomic `dist/` swap.
 *
 * @param error - Caught filesystem error.
 * @returns `true` if retrying may succeed once swap finishes.
 */
function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && TRANSIENT_FS_CODES.has(code)
}

/**
 * Resolves after `ms` milliseconds.
 *
 * @param ms - Delay duration in milliseconds.
 * @returns Promise resolving after the delay.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms)
  })
}

/**
 * Returns `true` when a changed filesystem path belongs to build output,
 * staging directories, caches, VCS metadata, or test artifacts and should not
 * trigger a watch rebuild.
 *
 * @param changed - Changed file or directory path.
 * @param outDirAbs - Canonical output directory path.
 * @returns `true` if the path should be ignored by watchers.
 */
export function isIgnoredWatchPath(changed: string, outDirAbs: string): boolean {
  const normalized = resolve(changed)
  const resolvedOut = resolve(outDirAbs)
  if (normalized === resolvedOut || normalized.startsWith(`${resolvedOut}${sep}`)) return true
  const segments = normalized.split(sep)
  return segments.some(
    (segment) =>
      segment === '.cache' ||
      segment === 'test-results' ||
      segment === 'playwright-report' ||
      segment === 'node_modules' ||
      segment === '.git' ||
      /^\..*-cache$/.test(segment) ||
      /^\.dist-(?:staging|backup)-/.test(segment),
  )
}

/** Options for {@link createStaticPreviewServer}. */
export interface StaticPreviewServerOptions {
  /** Enable Server-Sent Events live reload endpoint and HTML snippet injection (default `false`). */
  liveReload?: boolean
  /** Relative SSE endpoint path mounted under `site.basePath` (default `'__molecule_reload'`). */
  liveReloadPath?: string
  /** Keepalive comment interval in ms for SSE connections (default `15_000`; `0` disables). */
  sseKeepAliveMs?: number
  /**
   * When `site.basePath` is a non-root subpath (such as `'/blog/'`), respond
   * with HTTP `302` (`Location: ${basePath}${querySuffix}`) for `GET` and `HEAD`
   * requests to `'/'`. Defaults to `true`; set `false` to return `404` for `'/'`.
   */
  redirectRoot?: boolean
  /** Additional or overriding file extension MIME types. */
  mimeTypes?: Record<string, string>
  /** Retry attempts when `outDir` is mid-swap (default `6`). */
  swapRetryAttempts?: number
  /** Delay in ms between swap retries (default `25`). */
  swapRetryDelayMs?: number
  /** Relative JSON status endpoint path (default `'__molecule_preview_status'`, active when `getStatus` is supplied). */
  statusPath?: string
  /** Optional async live status provider for the JSON preview status endpoint. */
  getStatus?: () => Promise<StaticPreviewStatus> | StaticPreviewStatus
  /** Optional synchronous snapshot provider for lightweight build-identity response headers. */
  getStatusSnapshot?: () => StaticPreviewStatus
}

/** HTTP preview server returned by {@link createStaticPreviewServer}. */
export interface StaticPreviewServer extends Server {
  /** Mounted URL path of the SSE live-reload endpoint (when `liveReload: true`). */
  readonly liveReloadUrl: string | null
  /** Mounted URL path of the JSON preview status endpoint (when `getStatus` is supplied). */
  readonly statusUrl: string | null
  /** Number of currently connected SSE live-reload clients on THIS server instance. */
  readonly sseClientCount: number
  /** Push a reload event to all SSE clients connected to THIS server instance. */
  notifyReload: (payload?: { event?: string; data?: string }) => void
  /** Close all open SSE streams on THIS server instance. */
  closeClients: () => void
  /** Close SSE streams, stop accepting connections, and drain active sockets cleanly. */
  closeGracefully: (timeoutMs?: number) => Promise<void>
}

interface ResolvedAsset {
  filePath: string
  needsTrailingSlashRedirect: boolean
}

/**
 * Checks lexical path containment inside `root`.
 *
 * @param candidate - Resolved candidate path.
 * @param root - Resolved root directory.
 * @returns `true` when `candidate` is `root` or inside `root`.
 */
function isContainedPath(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

/**
 * Rejects symlinks and verifies realpath containment inside `rootRealpath`.
 *
 * @param filePath - Candidate file path.
 * @param rootRealpath - Canonical realpath of the serve root.
 * @returns `true` when `filePath` is not a symlink and resolves inside `rootRealpath`.
 */
async function isRealpathContained(filePath: string, rootRealpath: string): Promise<boolean> {
  const linkInfo = await lstat(filePath)
  if (linkInfo.isSymbolicLink()) return false
  const fileReal = await realpath(filePath)
  return isContainedPath(fileReal, rootRealpath)
}

/**
 * Resolves a request relative path against `serveRoot` with traversal and symlink checks.
 *
 * @param serveRoot - Canonical directory being served.
 * @param relPath - Request path relative to `basePath`.
 * @returns Resolution outcome (`asset`, `forbidden`, or `missing`).
 */
async function resolveAssetPath(
  serveRoot: string,
  relPath: string,
): Promise<{ kind: 'asset'; asset: ResolvedAsset } | { kind: 'forbidden' } | { kind: 'missing' }> {
  if (relPath.includes('\0') || relPath.includes('\\')) {
    return { kind: 'forbidden' }
  }
  const rawSegments = relPath.replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter(Boolean)
  const decodedSegments: string[] = []
  for (const seg of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    } catch (_error) {
      return { kind: 'forbidden' }
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      [...decoded].some((ch) => ch.charCodeAt(0) < 32)
    ) {
      return { kind: 'forbidden' }
    }
    decodedSegments.push(decoded)
  }

  const root = resolve(serveRoot)
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (_error) {
    return { kind: 'missing' }
  }

  const candidate = decodedSegments.length > 0 ? resolve(root, ...decodedSegments) : root
  if (!isContainedPath(candidate, root)) {
    return { kind: 'forbidden' }
  }

  const missingSlash = decodedSegments.length > 0 && !relPath.endsWith('/')
  try {
    const linkInfo = await lstat(candidate)
    if (linkInfo.isSymbolicLink()) {
      return { kind: 'forbidden' }
    }
    const info = await stat(candidate)
    if (info.isFile()) {
      if (!(await isRealpathContained(candidate, rootReal))) {
        return { kind: 'forbidden' }
      }
      return { kind: 'asset', asset: { filePath: candidate, needsTrailingSlashRedirect: false } }
    }
    if (info.isDirectory()) {
      const dirReal = await realpath(candidate)
      if (!isContainedPath(dirReal, rootReal)) {
        return { kind: 'forbidden' }
      }
      const indexFile = join(candidate, 'index.html')
      if (existsSync(indexFile)) {
        if (!(await isRealpathContained(indexFile, rootReal))) {
          return { kind: 'forbidden' }
        }
        return {
          kind: 'asset',
          asset: { filePath: indexFile, needsTrailingSlashRedirect: missingSlash },
        }
      }
    }
  } catch (_error) {
    // Missing direct path or concurrent dist/ swap: fall through.
  }

  return { kind: 'missing' }
}

/**
 * Reads a resolved static asset with bounded retries on transient atomic-swap errors.
 *
 * @param serveRoot - Canonical serve root directory.
 * @param relPath - Request path relative to `basePath`.
 * @param retryAttempts - Maximum attempts before returning `rebuilding`.
 * @param retryDelayMs - Delay between retries in milliseconds.
 * @returns Asset read outcome.
 */
async function readAssetWithSwapRetry(
  serveRoot: string,
  relPath: string,
  retryAttempts: number,
  retryDelayMs: number,
): Promise<
  | { kind: 'redirect' }
  | { kind: 'forbidden' }
  | { kind: 'file'; filePath: string; body: Buffer }
  | { kind: 'not-found'; body?: Buffer }
  | { kind: 'rebuilding' }
> {
  for (let attempt = 0; attempt < retryAttempts; attempt++) {
    const outcome = await resolveAssetPath(serveRoot, relPath)
    if (outcome.kind === 'forbidden') return { kind: 'forbidden' }
    if (outcome.kind === 'asset') {
      if (outcome.asset.needsTrailingSlashRedirect) return { kind: 'redirect' }
      try {
        const body = await readFile(outcome.asset.filePath)
        return { kind: 'file', filePath: outcome.asset.filePath, body }
      } catch (error) {
        if (isTransientFsError(error) && attempt + 1 < retryAttempts) {
          await sleep(retryDelayMs)
          continue
        }
        if (isTransientFsError(error)) return { kind: 'rebuilding' }
        throw error
      }
    }
    if (!existsSync(serveRoot)) {
      if (attempt + 1 < retryAttempts) {
        await sleep(retryDelayMs)
        continue
      }
      return { kind: 'rebuilding' }
    }
    const notFoundPath = join(serveRoot, '404.html')
    if (existsSync(notFoundPath)) {
      try {
        const rootReal = await realpath(resolve(serveRoot))
        if (await isRealpathContained(notFoundPath, rootReal)) {
          const body = await readFile(notFoundPath)
          return { kind: 'not-found', body }
        }
      } catch (error) {
        if (isTransientFsError(error) && attempt + 1 < retryAttempts) {
          await sleep(retryDelayMs)
          continue
        }
        if (isTransientFsError(error)) return { kind: 'rebuilding' }
        throw error
      }
    }
    return { kind: 'not-found' }
  }
  return { kind: 'rebuilding' }
}

/**
 * Builds the inline SSE live-reload script snippet for HTML responses.
 *
 * @param liveReloadUrl - Mounted SSE endpoint path.
 * @returns Script tag string.
 */
function buildLiveReloadSnippet(liveReloadUrl: string): string {
  const escaped = JSON.stringify(liveReloadUrl)
  return (
    `<script data-molecule-live-reload>` +
    `(function(){if(typeof EventSource!=='function')return;` +
    `var es=new EventSource(${escaped});` +
    `es.addEventListener('reload',function(){location.reload();});` +
    `})();</script>`
  )
}

/**
 * Injects the SSE live-reload script before `</body>` (or at the end of HTML).
 *
 * @param htmlBuffer - Original HTML response buffer.
 * @param liveReloadUrl - Mounted SSE endpoint path.
 * @returns Updated HTML buffer.
 */
function injectLiveReloadIntoHtml(htmlBuffer: Buffer, liveReloadUrl: string): Buffer {
  const html = htmlBuffer.toString('utf8')
  const snippet = buildLiveReloadSnippet(liveReloadUrl)
  const closingBody = html.lastIndexOf('</body>')
  const updated =
    closingBody !== -1
      ? `${html.slice(0, closingBody)}${snippet}${html.slice(closingBody)}`
      : `${html}${snippet}`
  return Buffer.from(updated, 'utf8')
}

/**
 * Close an HTTP server gracefully: stop accepting new connections, drop idle
 * keep-alive sockets immediately, and force-close stragglers after `timeoutMs`.
 *
 * @param server - Node HTTP server.
 * @param timeoutMs - Force-close deadline in ms (default `250`).
 */
export function closeServerGracefully(server: Server, timeoutMs = 250): Promise<void> {
  return new Promise((resolveClose) => {
    let finished = false
    let forceCloseTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (finished) return
      finished = true
      if (forceCloseTimer !== undefined) {
        clearTimeout(forceCloseTimer)
        forceCloseTimer = undefined
      }
      resolveClose()
    }
    if (!server.listening) {
      finish()
      return
    }
    forceCloseTimer = setTimeout(() => {
      server.closeAllConnections?.()
      finish()
    }, timeoutMs)
    forceCloseTimer.unref()
    server.close(() => {
      finish()
    })
    server.closeIdleConnections?.()
  })
}

/**
 * Create a local static preview HTTP server with canonical trailing-slash
 * redirects, `basePath` mounting, optional root-to-`basePath` `302` redirect
 * (`redirectRoot`, default `true` for `GET`/`HEAD /`), swap-retry asset reads,
 * strict path-traversal and symlink containment, and optional isolated SSE live
 * reload.
 *
 * Each server instance owns its own isolated SSE client set and keepalive timer.
 *
 * @param site - Site output directory and `basePath` mounting config.
 * @param options - Optional live-reload, `redirectRoot`, MIME, and swap-retry configuration.
 * @returns Node HTTP `Server` augmented with `notifyReload`, `closeClients`, and `closeGracefully`.
 */
export function createStaticPreviewServer(
  site: Pick<SiteConfig, 'outDir' | 'basePath' | 'mountBasePath'>,
  options: StaticPreviewServerOptions = {},
): StaticPreviewServer {
  const basePath = normalizeBasePath(site.basePath)
  const baseNoTrail = basePath === '/' ? '' : basePath.replace(/\/$/, '')
  const redirectRoot = options.redirectRoot !== false
  const serveRoot = resolveMountedDir(site.outDir, basePath, site.mountBasePath)
  const mimeTypes: Record<string, string> = { ...DEFAULT_MIME_TYPES, ...options.mimeTypes }
  const retryAttempts = Math.max(1, options.swapRetryAttempts ?? DEFAULT_SWAP_RETRY_ATTEMPTS)
  const retryDelayMs = Math.max(0, options.swapRetryDelayMs ?? DEFAULT_SWAP_RETRY_DELAY_MS)
  const liveReloadEnabled = Boolean(options.liveReload)
  const liveReloadSegment = (options.liveReloadPath ?? DEFAULT_LIVE_RELOAD_PATH).replace(/^\/+/, '')
  const liveReloadUrl = liveReloadEnabled ? `${basePath}${liveReloadSegment}` : null
  const statusSegment = (options.statusPath ?? DEFAULT_PREVIEW_STATUS_PATH).replace(/^\/+/, '')
  const statusUrl = options.getStatus ? `${basePath}${statusSegment}` : null
  const rootStatusUrl = options.getStatus ? `/${statusSegment}` : null
  const sseKeepAliveMs = options.sseKeepAliveMs ?? 15_000

  const statusHeaders = (): Record<string, string> => {
    const snap = options.getStatusSnapshot?.()
    if (!snap) return {}
    return {
      ...(snap.buildId ? { 'X-Molecule-Build-Id': snap.buildId } : {}),
      'X-Molecule-Source-Revision': snap.activeSourceRevision,
      'X-Molecule-Build-Status': snap.rebuildStatus,
    }
  }

  // Per-server isolated SSE client registry (zero shared module state).
  const sseClients = new Set<ServerResponse>()
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null

  const startKeepAlive = (): void => {
    if (keepAliveTimer || sseKeepAliveMs <= 0) return
    keepAliveTimer = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(': ping\n\n')
        } catch (_err) {
          sseClients.delete(client)
        }
      }
    }, sseKeepAliveMs)
    keepAliveTimer.unref()
  }

  const stopKeepAliveIfEmpty = (): void => {
    if (sseClients.size === 0 && keepAliveTimer) {
      clearInterval(keepAliveTimer)
      keepAliveTimer = null
    }
  }

  const closeClients = (): void => {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer)
      keepAliveTimer = null
    }
    for (const client of sseClients) {
      try {
        client.end()
      } catch (_err) {
        // Ignore already-closed client streams.
      }
    }
    sseClients.clear()
  }

  const notifyReload = (payload: { event?: string; data?: string } = {}): void => {
    const eventName = payload.event ?? 'reload'
    const data = payload.data ?? String(Date.now())
    const frame = `event: ${eventName}\ndata: ${data}\n\n`
    for (const client of [...sseClients]) {
      try {
        client.write(frame)
      } catch (_err) {
        sseClients.delete(client)
      }
    }
    stopKeepAliveIfEmpty()
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? '/'
    const queryIdx = rawUrl.indexOf('?')
    const querySuffix = queryIdx === -1 ? '' : rawUrl.slice(queryIdx)
    const rawPathPart = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx)

    // Reject explicit path-traversal / backslash / NUL probes BEFORE WHATWG URL normalization
    // collapses `/../` segments silently.
    if (
      rawPathPart.includes('\0') ||
      rawPathPart.includes('\\') ||
      /(?:^|\/)\.\.(?:\/|$)/.test(rawPathPart) ||
      /%2e%2e/i.test(rawPathPart) ||
      /%5c/i.test(rawPathPart) ||
      /%00/i.test(rawPathPart)
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }

    let urlPath = rawPathPart
    try {
      urlPath = new URL(rawUrl, 'http://127.0.0.1').pathname
    } catch (_error) {
      // Keep raw pathname fallback when req.url is not parseable.
    }

    if (
      options.getStatus &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      (urlPath === statusUrl || urlPath === rootStatusUrl)
    ) {
      Promise.resolve()
        .then(() => options.getStatus!())
        .then((status) => {
          const payload = JSON.stringify(status)
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...(status.buildId ? { 'X-Molecule-Build-Id': status.buildId } : {}),
            'X-Molecule-Source-Revision': status.activeSourceRevision,
            'X-Molecule-Build-Status': status.rebuildStatus,
          })
          res.end(req.method === 'HEAD' ? undefined : payload)
        })
        .catch((error: unknown) => {
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(
            req.method === 'HEAD'
              ? undefined
              : JSON.stringify({
                  error: error instanceof Error ? error.message : 'Status unavailable',
                }),
          )
        })
      return
    }

    if (liveReloadUrl && urlPath === liveReloadUrl) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.flushHeaders?.()
      res.write(': connected\n\n')
      sseClients.add(res)
      startKeepAlive()
      req.on('close', () => {
        sseClients.delete(res)
        stopKeepAliveIfEmpty()
      })
      return
    }

    if (
      baseNoTrail &&
      redirectRoot &&
      urlPath === '/' &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      res.writeHead(302, { Location: `${basePath}${querySuffix}` })
      res.end()
      return
    }
    if (baseNoTrail && urlPath === baseNoTrail) {
      res.writeHead(301, { Location: `${basePath}${querySuffix}` })
      res.end()
      return
    }
    if (baseNoTrail && !urlPath.startsWith(basePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    const relPath = baseNoTrail ? urlPath.slice(basePath.length) : urlPath
    readAssetWithSwapRetry(serveRoot, relPath, retryAttempts, retryDelayMs)
      .then((outcome) => {
        if (outcome.kind === 'forbidden') {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Forbidden')
          return
        }
        if (outcome.kind === 'redirect') {
          res.writeHead(301, { Location: `${urlPath}/${querySuffix}` })
          res.end()
          return
        }
        if (outcome.kind === 'file') {
          const ext = extname(outcome.filePath).toLowerCase()
          const mime = mimeTypes[ext] ?? 'application/octet-stream'
          const body =
            liveReloadUrl && ext === '.html'
              ? injectLiveReloadIntoHtml(outcome.body, liveReloadUrl)
              : outcome.body
          res.writeHead(200, { 'Content-Type': mime, ...statusHeaders() })
          res.end(body)
          return
        }
        if (outcome.kind === 'rebuilding') {
          res.writeHead(503, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Retry-After': '1',
          })
          res.end('Site build in progress; please retry.')
          return
        }
        if (outcome.body) {
          const body = liveReloadUrl
            ? injectLiveReloadIntoHtml(outcome.body, liveReloadUrl)
            : outcome.body
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(body)
          return
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not Found')
      })
      .catch((error: unknown) => {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(error instanceof Error ? error.message : 'Internal Server Error')
      })
  })

  server.on('close', closeClients)

  const augmented = server as StaticPreviewServer
  Object.defineProperties(augmented, {
    liveReloadUrl: { value: liveReloadUrl, enumerable: true },
    statusUrl: { value: statusUrl, enumerable: true },
    sseClientCount: { get: () => sseClients.size, enumerable: true },
    notifyReload: { value: notifyReload, enumerable: true },
    closeClients: { value: closeClients, enumerable: true },
    closeGracefully: {
      value: async (timeoutMs = 250): Promise<void> => {
        closeClients()
        await closeServerGracefully(server, timeoutMs)
      },
      enumerable: true,
    },
  })
  return augmented
}

/** Options for {@link createRebuildQueue}. */
export interface RebuildQueueOptions<T> {
  /** Debounce window in ms before starting a rebuild (default `120`). */
  debounceMs?: number
  /** Callback invoked after each successful rebuild. */
  onSuccess?: (result: T) => void
  /** Callback invoked if a rebuild rejects (never crashes the queue). */
  onError?: (error: unknown) => void
}

/** Debounced, serialized rebuild controller returned by {@link createRebuildQueue}. */
export interface RebuildQueue {
  /** Schedule a debounced rebuild (coalesces bursts and serializes concurrent runs). */
  schedule: () => void
  /** Trigger an immediate serialized rebuild (cancels any pending debounce timer). */
  triggerNow: () => Promise<void>
  /** Wait for any active or queued build to finish, bounded by optional `timeoutMs`. */
  waitForIdle: (timeoutMs?: number) => Promise<void>
  /** Stop scheduling future rebuilds and clear pending debounce timers. */
  stop: () => void
  /** Currently active build promise, if any. */
  readonly activeBuild: Promise<void> | null
}

/**
 * Create a debounced, strictly serialized rebuild queue: rapid change events
 * coalesce into one rebuild, and changes arriving mid-build enqueue at most
 * one follow-up pass after the current build settles.
 *
 * @param runBuild - Async build function.
 * @param options - Debounce timing and lifecycle callbacks.
 * @returns Isolated {@link RebuildQueue} controller.
 */
export function createRebuildQueue<T>(
  runBuild: () => Promise<T>,
  options: RebuildQueueOptions<T> = {},
): RebuildQueue {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_REBUILD_DEBOUNCE_MS)
  let stopped = false
  let building = false
  let pending = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activePromise: Promise<void> | null = null
  const idleWaiters = new Set<() => void>()

  const isIdle = (): boolean => timer === null && !building && activePromise === null && !pending

  const notifyIdleIfReady = (): void => {
    if (!isIdle()) return
    for (const resolveWaiter of [...idleWaiters]) {
      idleWaiters.delete(resolveWaiter)
      resolveWaiter()
    }
  }

  const execute = async (): Promise<void> => {
    if (stopped) return
    if (building) {
      pending = true
      if (activePromise) await activePromise
      return
    }
    building = true
    let loopSettled = false
    const runLoop = (async () => {
      try {
        while (!stopped) {
          pending = false
          try {
            const result = await Promise.resolve().then(() => runBuild())
            if (!stopped) options.onSuccess?.(result)
          } catch (error) {
            if (!stopped) options.onError?.(error)
          }
          if (!pending || stopped) break
        }
      } finally {
        loopSettled = true
        building = false
        activePromise = null
        notifyIdleIfReady()
      }
    })()
    if (!loopSettled) {
      activePromise = runLoop
    }
    await runLoop
  }

  const schedule = (): void => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (!stopped) {
        void execute()
      } else {
        notifyIdleIfReady()
      }
    }, debounceMs)
  }

  const triggerNow = async (): Promise<void> => {
    if (stopped) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    await execute()
  }

  const waitForIdle = (timeoutMs?: number): Promise<void> => {
    if (isIdle()) return Promise.resolve()
    return new Promise<void>((resolveIdle) => {
      let settled = false
      let deadline: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (settled) return
        settled = true
        idleWaiters.delete(done)
        if (deadline !== undefined) {
          clearTimeout(deadline)
          deadline = undefined
        }
        resolveIdle()
      }
      idleWaiters.add(done)
      if (timeoutMs !== undefined) {
        deadline = setTimeout(done, timeoutMs)
        deadline.unref()
      }
    })
  }

  const stop = (): void => {
    stopped = true
    pending = false
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    notifyIdleIfReady()
  }

  return {
    schedule,
    triggerNow,
    waitForIdle,
    stop,
    get activeBuild() {
      return activePromise
    },
  }
}

/** Options for {@link startStaticDevServer}. */
export interface StartStaticDevServerOptions<TBuildResult = unknown> {
  /** Resolved static site configuration. */
  site: SiteConfig
  /**
   * Build callback executed on startup (when needed) and on content-only watch rebuilds.
   * Optional when `buildEntry` or `buildCommand` is supplied.
   */
  build?: () => Promise<TBuildResult>
  /**
   * Executable build script module (for example `src/build.ts` or `dist/build.js`).
   * Once a file in `codeWatchDirs` changes (or whenever `build` is omitted), each rebuild
   * executes this entry in a fresh child process so renderer/code edits reload cleanly
   * without stale ESM module caches.
   */
  buildEntry?: string
  /**
   * Explicit subprocess command for isolated fresh-code builds (takes precedence over
   * `buildEntry` when both are provided).
   */
  buildCommand?: BuildCommandSpec
  /** Host interface to bind (defaults to `'127.0.0.1'`). */
  host?: string
  /** TCP port to listen on (`0` selects an ephemeral port; defaults to `Number(process.env.PORT ?? 4173) || 4173`). */
  port?: number
  /** Watch source directories for rebuilds (default `true`). */
  watch?: boolean
  /** Content directories to watch when `watch` is `true` (defaults to `[site.postsDir, site.publicDir]`). */
  watchDirs?: readonly string[]
  /**
   * Code/renderer directories to watch when `watch` is `true` (for example `[resolve(site.rootDir, 'src')]`).
   * Changes here switch subsequent rebuilds to isolated fresh-module execution (`buildEntry` / `buildCommand`)
   * when configured and invoke `onCodeChange` if supplied.
   */
  codeWatchDirs?: readonly string[]
  /**
   * Stat/content-digest polling fallback interval in ms while `watch` is `true`.
   * Defaults to `300` when `codeWatchDirs` is non-empty, or `0` otherwise (set `0` to disable).
   */
  pollIntervalMs?: number
  /** Relative JSON status endpoint path (default `'__molecule_preview_status'`). */
  statusPath?: string
  /** Debounce interval for watch rebuilds in ms (default `120`). */
  debounceMs?: number
  /** Enable SSE live reload (default `true`). */
  liveReload?: boolean
  /**
   * Redirect `GET`/`HEAD` requests for `'/'` with HTTP `302` to `site.basePath`
   * (preserving query strings) when `site.basePath` is a subpath (default `true`;
   * forwarded to {@link createStaticPreviewServer}).
   */
  redirectRoot?: boolean
  /** Additional preview server options. */
  serverOptions?: Omit<StaticPreviewServerOptions, 'liveReload' | 'getStatus' | 'getStatusSnapshot'>
  /** Maximum ms to drain an in-flight build during shutdown (default `6_000`). */
  shutdownDrainMs?: number
  /** Register `SIGTERM` and `SIGINT` handlers for graceful drain (default `true`). */
  registerSignalHandlers?: boolean
  /** Optional hook invoked after a signal-initiated drain completes (defaults to `() => process.exit(0)`). */
  onSignalShutdownComplete?: () => void
  /** Callback invoked when a watched code/renderer file changes. */
  onCodeChange?: (changedPath?: string) => void
  /** Callback invoked after each watch rebuild succeeds. */
  onRebuild?: (result: TBuildResult | IsolatedBuildResult) => void
  /** Callback invoked if a watch rebuild fails. */
  onRebuildError?: (error: unknown) => void
}

/** Running dev server handle returned by {@link startStaticDevServer}. */
export interface StaticDevServerHandle {
  readonly server: StaticPreviewServer
  readonly queue: RebuildQueue
  readonly host: string
  readonly port: number
  readonly url: string
  readonly liveReloadUrl: string | null
  /** Full URL of the JSON preview status endpoint (build identity, revision, serving root). */
  readonly statusUrl: string
  /** Compute and return the live preview status (including current on-disk source revision). */
  getStatus: () => Promise<StaticPreviewStatus>
  /** Trigger a serialized rebuild programmatically (also pushes SSE reload on success). */
  rebuildNow: () => Promise<void>
  /** Idempotently close watchers, SSE clients, HTTP server, and drain any in-flight build. */
  close: () => Promise<void>
}

/**
 * Start a local static-site dev server bound to `127.0.0.1` (by default) with
 * initial build, debounced serialized watch rebuilds, isolated fresh-code reload
 * when renderer/code files change, live preview revision status, SSE live reload,
 * and graceful `SIGTERM`/`SIGINT` drain.
 *
 * @param options - Site config, build callback/entry, host/port, watch dirs, and lifecycle hooks.
 * @returns Running {@link StaticDevServerHandle}.
 */
export async function startStaticDevServer<TBuildResult = unknown>(
  options: StartStaticDevServerOptions<TBuildResult>,
): Promise<StaticDevServerHandle> {
  if (!options.build && !options.buildEntry && !options.buildCommand) {
    throw new Error(
      'startStaticDevServer requires at least one of build, buildEntry, or buildCommand',
    )
  }
  const { site } = options
  const host = options.host ?? '127.0.0.1'
  const requestedPort =
    options.port !== undefined ? options.port : Number(process.env.PORT ?? 4173) || 4173
  const watchEnabled = options.watch !== false
  const liveReload = options.liveReload !== false
  const shutdownDrainMs = options.shutdownDrainMs ?? DEFAULT_SHUTDOWN_DRAIN_MS
  const registerSignals = options.registerSignalHandlers !== false

  const outDirAbs = resolve(site.outDir)
  const normalizedBase = normalizeBasePath(site.basePath)
  const servingRoot = resolve(resolveMountedDir(site.outDir, normalizedBase, site.mountBasePath))
  const contentDirs = [
    ...new Set((options.watchDirs ?? [site.postsDir, site.publicDir]).map((d) => resolve(d))),
  ]
  const codeDirs = [...new Set((options.codeWatchDirs ?? []).map((d) => resolve(d)))]
  const pollIntervalMs =
    options.pollIntervalMs !== undefined
      ? Math.max(0, options.pollIntervalMs)
      : codeDirs.length > 0
        ? DEFAULT_CODE_POLL_INTERVAL_MS
        : 0

  const watchers = new Set<FSWatcher>()
  const activeBuildChildren = new Set<ChildProcess>()
  const processNonce = randomBytes(4).toString('hex')
  let server: StaticPreviewServer | null = null
  let initialBuildPromise: Promise<void> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let pollInFlight = false
  let closed = false
  let closePromise: Promise<void> | null = null

  // Tracks whether codeWatchDirs changed since startup so subsequent builds run in a fresh
  // isolated child process instead of reusing stale in-process ESM modules.
  let codeChangedSinceStartup = false

  // Authoritative build revision state (never marks a failed rebuild as current).
  let buildSequence = 0
  let buildId: string | null = null
  let activeSourceRevision = '0000000000000000'
  let completedBuildRevision: string | null = null
  let rebuildStatus: StaticRebuildState = 'idle'
  let lastBuiltAt: string | null = null
  let lastBuildError: string | null = null
  let lastObservedContentRev = ''
  let lastObservedCodeRev = ''

  const computeCombinedRevision = async (): Promise<{
    combined: string
    contentRev: string
    codeRev: string
  }> => {
    const contentRev = await computeWatchSourceRevision(contentDirs, outDirAbs, isIgnoredWatchPath)
    const codeRev =
      codeDirs.length > 0
        ? await computeWatchSourceRevision(codeDirs, outDirAbs, isIgnoredCodeWatchPath)
        : ''
    const combined = codeRev
      ? createHash('sha256').update(`${codeRev}:${contentRev}`).digest('hex').slice(0, 16)
      : contentRev
    return { combined, contentRev, codeRev }
  }

  const buildStatusObject = (liveSourceRevision: string): StaticPreviewStatus => {
    const isCurrent =
      (rebuildStatus === 'succeeded' || rebuildStatus === 'idle') &&
      completedBuildRevision !== null &&
      completedBuildRevision === liveSourceRevision
    return {
      buildId,
      buildSequence,
      activeSourceRevision: liveSourceRevision,
      completedBuildRevision,
      isCurrent,
      rebuildStatus,
      lastBuiltAt,
      lastBuildError,
      servingRoot,
      basePath: normalizedBase,
      rootDir: resolve(site.rootDir),
      pid: process.pid,
    }
  }

  const getStatus = async (): Promise<StaticPreviewStatus> => {
    const { combined } = await computeCombinedRevision()
    activeSourceRevision = combined
    return buildStatusObject(combined)
  }

  const getStatusSnapshot = (): StaticPreviewStatus => buildStatusObject(activeSourceRevision)

  const runSubprocessBuild = (): Promise<IsolatedBuildResult> => {
    const spec: BuildCommandSpec = options.buildCommand
      ? options.buildCommand
      : (() => {
          const inv = resolveBuildEntryInvocation(options.buildEntry!, site.rootDir)
          return { command: inv.command, args: inv.args, cwd: site.rootDir }
        })()
    const command = spec.command
    const args = [...(spec.args ?? [])]
    const cwd = spec.cwd ?? site.rootDir
    const timeoutMs = spec.timeoutMs ?? DEFAULT_BUILD_SUBPROCESS_TIMEOUT_MS
    const env = spec.env ? { ...process.env, ...spec.env } : { ...process.env }

    return new Promise<IsolatedBuildResult>((resolveRun, rejectRun) => {
      const child = execFile(
        command,
        args,
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          activeBuildChildren.delete(child)
          if (error) {
            const detail = (stderr || stdout || error.message || 'Subprocess build failed').trim()
            rejectRun(new Error(detail.slice(0, 2_000)))
            return
          }
          resolveRun({
            mode: 'subprocess',
            command,
            args,
            output: String(stdout ?? '').trim(),
          })
        },
      )
      activeBuildChildren.add(child)
    })
  }

  const executeTrackedBuild = async (
    isWatchBuild: boolean,
  ): Promise<TBuildResult | IsolatedBuildResult> => {
    const { combined, contentRev, codeRev } = await computeCombinedRevision()
    if (codeDirs.length > 0 && lastObservedCodeRev !== '' && codeRev !== lastObservedCodeRev) {
      codeChangedSinceStartup = true
    }
    activeSourceRevision = combined
    lastObservedContentRev = contentRev
    lastObservedCodeRev = codeRev
    const attemptRevision = combined
    rebuildStatus = 'building'

    const useSubprocess =
      Boolean(options.buildCommand || options.buildEntry) &&
      (codeChangedSinceStartup || !options.build)

    let succeeded = false
    let buildResult!: TBuildResult | IsolatedBuildResult
    let caughtError: unknown
    try {
      buildResult = useSubprocess
        ? await runSubprocessBuild()
        : await Promise.resolve().then(() => options.build!())
      succeeded = true
    } catch (error) {
      caughtError = error
    }

    // Recompute the live disk digest BEFORE publishing terminal rebuild state so status
    // transitions and lifecycle callbacks commit atomically in one synchronous turn.
    const after = await computeCombinedRevision()
    if (succeeded) {
      buildSequence += 1
      completedBuildRevision = attemptRevision
      buildId = `b${buildSequence}-${attemptRevision.slice(0, 12)}-${processNonce}`
      lastBuiltAt = new Date().toISOString()
      lastBuildError = null
      activeSourceRevision = after.combined
      rebuildStatus = 'succeeded'
      if (isWatchBuild && !closed) {
        server?.notifyReload({ event: 'reload', data: buildId })
        options.onRebuild?.(buildResult)
      }
      return buildResult
    }

    // Never advance completedBuildRevision or buildId on a failed rebuild.
    activeSourceRevision = after.combined
    lastBuildError = caughtError instanceof Error ? caughtError.message : String(caughtError)
    rebuildStatus = 'failed'
    if (isWatchBuild && !closed) {
      options.onRebuildError?.(caughtError)
    }
    throw caughtError
  }

  const queue = createRebuildQueue(() => executeTrackedBuild(true), {
    debounceMs: options.debounceMs,
  })

  const waitForInitialBuild = (): Promise<void> => {
    const active = initialBuildPromise
    if (!active) return Promise.resolve()
    return new Promise((resolveWait) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveWait()
      }
      const timer = setTimeout(done, shutdownDrainMs)
      timer.unref()
      void active.finally(done)
    })
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    queue.stop()
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch (_err) {
        // Ignore close errors during shutdown.
      }
    }
    watchers.clear()
    const serverClosed = server ? server.closeGracefully() : Promise.resolve()
    closePromise = Promise.all([
      serverClosed,
      waitForInitialBuild(),
      queue.waitForIdle(shutdownDrainMs),
    ])
      .then(() => {
        for (const child of [...activeBuildChildren]) {
          try {
            child.kill('SIGTERM')
          } catch (_err) {
            // Child already exited.
          }
        }
        activeBuildChildren.clear()
      })
      .finally(() => {
        if (registerSignals) {
          process.off('SIGTERM', onSignal)
          process.off('SIGINT', onSignal)
        }
      })
    return closePromise
  }

  const onSignal = (): void => {
    void close().finally(() => {
      if (options.onSignalShutdownComplete) {
        options.onSignalShutdownComplete()
      } else {
        process.exit(0)
      }
    })
  }

  if (registerSignals) {
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
  }

  try {
    if (watchEnabled || !existsSync(servingRoot)) {
      let initialError: unknown
      let failed = false
      const initialBuild = executeTrackedBuild(false)
        .then(() => undefined)
        .catch((err) => {
          initialError = err
          failed = true
        })
        .finally(() => {
          if (initialBuildPromise === initialBuild) initialBuildPromise = null
        })
      initialBuildPromise = initialBuild
      await initialBuild
      if (failed) {
        throw initialError
      }
    } else {
      const { combined, contentRev, codeRev } = await computeCombinedRevision()
      activeSourceRevision = combined
      lastObservedContentRev = contentRev
      lastObservedCodeRev = codeRev
      completedBuildRevision = combined
      buildId = `static-${combined.slice(0, 12)}-${processNonce}`
      rebuildStatus = 'idle'
    }

    if (closed) {
      throw new Error('Static dev server shut down before listening')
    }

    server = createStaticPreviewServer(site, {
      ...options.serverOptions,
      ...(options.redirectRoot !== undefined ? { redirectRoot: options.redirectRoot } : {}),
      ...(options.statusPath !== undefined ? { statusPath: options.statusPath } : {}),
      liveReload,
      getStatus,
      getStatusSnapshot,
    })

    if (watchEnabled) {
      const attachDirWatcher = (dir: string, isCode: boolean): void => {
        if (closed || !existsSync(dir)) return
        const watchedRoot = resolve(dir)
        try {
          const watcher = watch(dir, { recursive: true }, (_event, filename) => {
            if (closed) return
            const changed = filename ? resolve(watchedRoot, String(filename)) : undefined
            if (changed) {
              if (
                isCode
                  ? isIgnoredCodeWatchPath(changed, outDirAbs)
                  : isIgnoredWatchPath(changed, outDirAbs)
              ) {
                return
              }
            }
            if (isCode) {
              codeChangedSinceStartup = true
              options.onCodeChange?.(changed)
            }
            queue.schedule()
          })
          watcher.on('error', () => {
            watchers.delete(watcher)
            try {
              watcher.close()
            } catch (_err) {
              // Ignore close errors on invalidated watch descriptors.
            }
          })
          watchers.add(watcher)
        } catch (_err) {
          // Directory vanished or unwatched platform edge case: skip safely.
        }
      }

      for (const dir of contentDirs) attachDirWatcher(dir, false)
      for (const dir of codeDirs) attachDirWatcher(dir, true)

      if (pollIntervalMs > 0) {
        pollTimer = setInterval(() => {
          if (closed || pollInFlight) return
          pollInFlight = true
          void computeCombinedRevision()
            .then(({ combined, contentRev, codeRev }) => {
              if (closed) return
              activeSourceRevision = combined
              const codeMutated = codeDirs.length > 0 && codeRev !== lastObservedCodeRev
              const contentMutated = contentRev !== lastObservedContentRev
              if (!codeMutated && !contentMutated) return
              lastObservedCodeRev = codeRev
              lastObservedContentRev = contentRev
              if (codeMutated) {
                codeChangedSinceStartup = true
                options.onCodeChange?.()
              }
              queue.schedule()
            })
            .catch((_error) => {
              // Ignore transient fs errors during poll walk.
            })
            .finally(() => {
              pollInFlight = false
            })
        }, pollIntervalMs)
        pollTimer.unref()
      }
    }

    if (closed) {
      throw new Error('Static dev server shut down before listening')
    }

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error): void => {
        server!.off('listening', onListening)
        rejectListen(err)
      }
      const onListening = (): void => {
        server!.off('error', onError)
        resolveListen()
      }
      server!.once('error', onError)
      server!.once('listening', onListening)
      server!.listen(requestedPort, host)
    })

    if (closed) {
      throw new Error('Static dev server shut down while listening')
    }
  } catch (error) {
    await close()
    throw error
  }

  const addr = server.address() as AddressInfo | null
  const boundPort = addr?.port ?? requestedPort
  const statusPathMounted = server.statusUrl ?? `${normalizedBase}${DEFAULT_PREVIEW_STATUS_PATH}`

  return {
    server,
    queue,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}${normalizedBase}`,
    liveReloadUrl: server.liveReloadUrl,
    statusUrl: `http://${host}:${boundPort}${statusPathMounted}`,
    getStatus,
    rebuildNow: () => queue.triggerNow(),
    close,
  }
}
