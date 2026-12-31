/**
 * Local static preview server, debounced serialized watch rebuild queue,
 * swap-retry asset serving, isolated SSE live reload, path-traversal and
 * symlink containment, and graceful `SIGTERM`/`SIGINT` drain.
 *
 * Exported from `@molecule/api-static-site/dev`.
 *
 * @module
 */

import { existsSync, type FSWatcher, watch } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, resolve, sep } from 'node:path'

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
}

/** HTTP preview server returned by {@link createStaticPreviewServer}. */
export interface StaticPreviewServer extends Server {
  /** Mounted URL path of the SSE live-reload endpoint (when `liveReload: true`). */
  readonly liveReloadUrl: string | null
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
  const sseKeepAliveMs = options.sseKeepAliveMs ?? 15_000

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
          res.writeHead(200, { 'Content-Type': mime })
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
  /** Build callback executed on startup (when needed) and on every debounced watch rebuild. */
  build: () => Promise<TBuildResult>
  /** Host interface to bind (defaults to `'127.0.0.1'`). */
  host?: string
  /** TCP port to listen on (`0` selects an ephemeral port; defaults to `Number(process.env.PORT ?? 4173) || 4173`). */
  port?: number
  /** Watch source directories for rebuilds (default `true`). */
  watch?: boolean
  /** Directories to watch when `watch` is `true` (defaults to `[site.postsDir, site.publicDir]`). */
  watchDirs?: readonly string[]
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
  serverOptions?: Omit<StaticPreviewServerOptions, 'liveReload'>
  /** Maximum ms to drain an in-flight build during shutdown (default `6_000`). */
  shutdownDrainMs?: number
  /** Register `SIGTERM` and `SIGINT` handlers for graceful drain (default `true`). */
  registerSignalHandlers?: boolean
  /** Optional hook invoked after a signal-initiated drain completes (defaults to `() => process.exit(0)`). */
  onSignalShutdownComplete?: () => void
  /** Callback invoked after each watch rebuild succeeds. */
  onRebuild?: (result: TBuildResult) => void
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
  /** Trigger a serialized rebuild programmatically (also pushes SSE reload on success). */
  rebuildNow: () => Promise<void>
  /** Idempotently close watchers, SSE clients, HTTP server, and drain any in-flight build. */
  close: () => Promise<void>
}

/**
 * Start a local static-site dev server bound to `127.0.0.1` (by default) with
 * initial build, debounced serialized watch rebuilds, SSE live reload, and
 * graceful `SIGTERM`/`SIGINT` drain.
 *
 * @param options - Site config, build callback, host/port, watch dirs, and lifecycle hooks.
 * @returns Running {@link StaticDevServerHandle}.
 */
export async function startStaticDevServer<TBuildResult = unknown>(
  options: StartStaticDevServerOptions<TBuildResult>,
): Promise<StaticDevServerHandle> {
  const { site } = options
  const host = options.host ?? '127.0.0.1'
  const requestedPort =
    options.port !== undefined ? options.port : Number(process.env.PORT ?? 4173) || 4173
  const watchEnabled = options.watch !== false
  const liveReload = options.liveReload !== false
  const shutdownDrainMs = options.shutdownDrainMs ?? DEFAULT_SHUTDOWN_DRAIN_MS
  const registerSignals = options.registerSignalHandlers !== false

  const watchers = new Set<FSWatcher>()
  let server: StaticPreviewServer | null = null
  let initialBuildPromise: Promise<void> | null = null
  let closed = false
  let closePromise: Promise<void> | null = null

  const queue = createRebuildQueue(options.build, {
    debounceMs: options.debounceMs,
    onSuccess: (result) => {
      server?.notifyReload({ event: 'reload', data: String(Date.now()) })
      options.onRebuild?.(result)
    },
    onError: (error) => {
      options.onRebuildError?.(error)
    },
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
      .then(() => undefined)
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
    const serveRoot = resolveMountedDir(site.outDir, site.basePath, site.mountBasePath)
    if (watchEnabled || !existsSync(serveRoot)) {
      let initialError: unknown
      let failed = false
      const initialBuild = options
        .build()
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
    }

    if (closed) {
      throw new Error('Static dev server shut down before listening')
    }

    server = createStaticPreviewServer(site, {
      ...options.serverOptions,
      ...(options.redirectRoot !== undefined ? { redirectRoot: options.redirectRoot } : {}),
      liveReload,
    })

    if (watchEnabled) {
      const outDirAbs = resolve(site.outDir)
      const dirs = [...new Set(options.watchDirs ?? [site.postsDir, site.publicDir])]
      for (const dir of dirs) {
        if (closed || !existsSync(dir)) continue
        const watchedRoot = resolve(dir)
        try {
          const watcher = watch(dir, { recursive: true }, (_event, filename) => {
            if (closed) return
            if (filename) {
              const changed = resolve(watchedRoot, String(filename))
              if (isIgnoredWatchPath(changed, outDirAbs)) return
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
  const normalizedBase = normalizeBasePath(site.basePath)

  return {
    server,
    queue,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}${normalizedBase}`,
    liveReloadUrl: server.liveReloadUrl,
    rebuildNow: () => queue.triggerNow(),
    close,
  }
}
