import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  closeServerGracefully,
  createRebuildQueue,
  createStaticPreviewServer,
  isIgnoredWatchPath,
  startStaticDevServer,
} from '../dev.js'
import { buildSite, resolveSiteConfig } from '../index.js'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void>> = []

async function makeTempDir(prefix = 'mol-static-dev-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const close = closeables.pop()!
    await close().catch((_error) => {
      // Test resource may already be closed during teardown.
    })
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function rawRequest(
  port: number,
  rawPath: string,
  method = 'GET',
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        resolveReq({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', rejectReq)
    req.end()
  })
}

interface SseClientHandle {
  chunks: string[]
  waitForText: (needle: string, timeoutMs?: number) => Promise<void>
  close: () => void
}

function connectSse(port: number, path: string): Promise<SseClientHandle> {
  return new Promise((resolveConn, rejectConn) => {
    const chunks: string[] = []
    const listeners: Array<() => void> = []
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Accept: 'text/event-stream' } },
      (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          chunks.push(chunk)
          for (const fn of [...listeners]) fn()
        })
        const handle: SseClientHandle = {
          chunks,
          waitForText: (needle, timeoutMs = 4_000) =>
            new Promise((resolveWait, rejectWait) => {
              const check = (): boolean => chunks.join('').includes(needle)
              if (check()) {
                resolveWait()
                return
              }
              const timer = setTimeout(() => {
                rejectWait(
                  new Error(
                    `Timed out waiting for SSE text "${needle}". Received: ${JSON.stringify(chunks.join(''))}`,
                  ),
                )
              }, timeoutMs)
              const onChunk = (): void => {
                if (!check()) return
                clearTimeout(timer)
                const idx = listeners.indexOf(onChunk)
                if (idx !== -1) listeners.splice(idx, 1)
                resolveWait()
              }
              listeners.push(onChunk)
            }),
          close: () => {
            req.destroy()
          },
        }
        resolveConn(handle)
      },
    )
    req.on('error', rejectConn)
    req.end()
  })
}

describe('isIgnoredWatchPath', () => {
  it('ignores outDir, staging/backup dirs, caches, node_modules, and test artifacts', () => {
    const outDir = '/tmp/site/dist'
    expect(isIgnoredWatchPath('/tmp/site/dist/index.html', outDir)).toBe(true)
    expect(isIgnoredWatchPath('/tmp/site/.dist-staging-123/index.html', outDir)).toBe(true)
    expect(isIgnoredWatchPath('/tmp/site/.dist-backup-123/index.html', outDir)).toBe(true)
    expect(isIgnoredWatchPath('/tmp/site/.cache/summaries.json', outDir)).toBe(true)
    expect(isIgnoredWatchPath('/tmp/site/node_modules/pkg/index.js', outDir)).toBe(true)
    expect(isIgnoredWatchPath('/tmp/site/posts/hello.md', outDir)).toBe(false)
  })
})

describe('createRebuildQueue', () => {
  it('debounces rapid bursts, serializes mid-build edits without overlap, and survives errors', async () => {
    let active = 0
    let maxConcurrent = 0
    const runs: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    const errors: unknown[] = []
    const successes: number[] = []

    const queue = createRebuildQueue(
      async () => {
        active += 1
        maxConcurrent = Math.max(maxConcurrent, active)
        const id = runs.length + 1
        runs.push(id)
        if (id === 1) await firstGate
        active -= 1
        if (id === 2) throw new Error('transient build failure')
        return id
      },
      {
        debounceMs: 20,
        onSuccess: (n) => successes.push(n),
        onError: (e) => errors.push(e),
      },
    )

    // Burst of 5 rapid schedules coalesces into 1 run.
    for (let i = 0; i < 5; i++) queue.schedule()
    await new Promise((r) => setTimeout(r, 45))
    expect(runs).toEqual([1])

    // Mid-build schedules coalesce into exactly 1 queued follow-up run (no overlap).
    queue.schedule()
    queue.schedule()
    await new Promise((r) => setTimeout(r, 35))
    expect(runs).toEqual([1])
    releaseFirst()
    await queue.waitForIdle()

    expect(maxConcurrent).toBe(1)
    expect(runs).toEqual([1, 2])
    expect(successes).toEqual([1])
    expect(errors).toHaveLength(1)

    // Queue remains healthy after an error.
    await queue.triggerNow()
    expect(runs).toEqual([1, 2, 3])
    expect(successes).toEqual([1, 3])
    queue.stop()
  })

  it('waitForIdle awaits pending debounce timers and scheduled builds, and concurrent triggerNow awaits the queued follow-up build', async () => {
    const completed: number[] = []
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    let notifyFirstStarted!: () => void
    const firstStarted = new Promise<void>((r) => {
      notifyFirstStarted = r
    })
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r
    })
    let callCount = 0

    const queue = createRebuildQueue(
      async () => {
        callCount += 1
        const id = callCount
        if (id === 2) {
          notifyFirstStarted()
          await firstGate
        } else if (id === 3) {
          await secondGate
        }
        completed.push(id)
        return id
      },
      { debounceMs: 35 },
    )

    // schedule() followed immediately by waitForIdle() must wait until the debounced build finishes.
    queue.schedule()
    await queue.waitForIdle()
    expect(completed).toEqual([1])

    // Concurrent triggerNow() while build 2 is active must not resolve until follow-up build 3 completes.
    const firstTrigger = queue.triggerNow()
    await firstStarted
    let concurrentResolved = false
    const secondTrigger = queue.triggerNow().then(() => {
      concurrentResolved = true
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(concurrentResolved).toBe(false)

    releaseFirst()
    await new Promise((r) => setTimeout(r, 20))
    // Build 2 finished, build 3 is still blocked -> concurrent triggerNow must STILL be pending.
    expect(completed).toEqual([1, 2])
    expect(concurrentResolved).toBe(false)

    releaseSecond()
    await Promise.all([firstTrigger, secondTrigger])
    expect(concurrentResolved).toBe(true)
    expect(completed).toEqual([1, 2, 3])
    queue.stop()
  })

  it('settles cleanly and never hangs waitForIdle when runBuild throws synchronously', async () => {
    let calls = 0
    const errors: unknown[] = []
    const successes: number[] = []

    const queue = createRebuildQueue<number>(
      (() => {
        calls += 1
        if (calls <= 2) {
          throw new Error(`synchronous failure ${calls}`)
        }
        return Promise.resolve(calls)
      }) as () => Promise<number>,
      {
        debounceMs: 10,
        onError: (err) => errors.push(err),
        onSuccess: (n) => successes.push(n),
      },
    )

    // Synchronous throw during triggerNow settles and leaves queue idle immediately.
    await queue.triggerNow()
    expect(queue.activeBuild).toBeNull()
    await queue.waitForIdle()
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('synchronous failure 1')

    // Synchronous throw during debounced schedule() also settles waitForIdle without hanging.
    queue.schedule()
    await queue.waitForIdle()
    expect(queue.activeBuild).toBeNull()
    expect(errors).toHaveLength(2)
    expect((errors[1] as Error).message).toBe('synchronous failure 2')

    // Subsequent build runs normally after synchronous failures.
    await queue.triggerNow()
    await queue.waitForIdle()
    expect(successes).toEqual([3])
    queue.stop()
  })
})

describe('createStaticPreviewServer', () => {
  it('enforces nested basePath routing, path traversal rejection, symlink containment, and swap-retry serving', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist')
    const mounted = join(outDir, 'docs')
    await mkdir(join(mounted, 'guide'), { recursive: true })
    await writeFile(
      join(mounted, 'index.html'),
      '<!doctype html><html><body>Docs Home</body></html>',
    )
    await writeFile(
      join(mounted, 'guide', 'index.html'),
      '<!doctype html><html><body>Guide Page</body></html>',
    )
    await writeFile(
      join(mounted, '404.html'),
      '<!doctype html><html><body>Custom 404</body></html>',
    )

    // Plant an outside secret and a symlink inside mounted pointing outside.
    const outsideSecret = join(root, 'secret.txt')
    await writeFile(outsideSecret, 'TOP_SECRET')
    await symlink(outsideSecret, join(mounted, 'escape.txt'))

    const server = createStaticPreviewServer(
      { outDir, basePath: '/docs/', mountBasePath: true },
      { swapRetryAttempts: 8, swapRetryDelayMs: 15 },
    )
    closeables.push(() => server.closeGracefully())

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const { port } = server.address() as AddressInfo

    // Base path missing trailing slash -> 301 redirect.
    const redirBase = await rawRequest(port, '/docs')
    expect(redirBase.status).toBe(301)
    expect(redirBase.headers.location).toBe('/docs/')

    // Clean directory URL missing trailing slash -> 301 redirect.
    const redirGuide = await rawRequest(port, '/docs/guide')
    expect(redirGuide.status).toBe(301)
    expect(redirGuide.headers.location).toBe('/docs/guide/')

    // Valid page under nested basePath -> 200.
    const okGuide = await rawRequest(port, '/docs/guide/')
    expect(okGuide.status).toBe(200)
    expect(okGuide.body).toContain('Guide Page')

    // Outside basePath -> 404.
    const outsideBase = await rawRequest(port, '/other/')
    expect(outsideBase.status).toBe(404)

    // Missing page inside basePath -> custom 404.html.
    const missing = await rawRequest(port, '/docs/nope/')
    expect(missing.status).toBe(404)
    expect(missing.body).toContain('Custom 404')

    // Path traversal probes and symlink escape -> 403 Forbidden (never serve secret).
    for (const badPath of [
      '/docs/../secret.txt',
      '/docs/%2e%2e/secret.txt',
      '/docs/..%5csecret.txt',
      '/docs/escape.txt',
    ]) {
      const res = await rawRequest(port, badPath)
      expect(res.status, badPath).toBe(403)
      expect(res.body).not.toContain('TOP_SECRET')
    }

    // Swap-retry: temporarily move outDir away and restore mid-request -> succeeds with 200!
    const tempMoved = join(root, 'dist-moving')
    await rename(outDir, tempMoved)
    setTimeout(() => {
      void rename(tempMoved, outDir)
    }, 30)
    const retried = await rawRequest(port, '/docs/')
    expect(retried.status).toBe(200)
    expect(retried.body).toContain('Docs Home')
  })

  it('isolates SSE live-reload clients completely between concurrent preview server instances', async () => {
    const rootA = await makeTempDir('mol-iso-a-')
    const rootB = await makeTempDir('mol-iso-b-')
    await writeFile(join(rootA, 'index.html'), '<!doctype html><html><body>Site A</body></html>')
    await writeFile(join(rootB, 'index.html'), '<!doctype html><html><body>Site B</body></html>')

    const serverA = createStaticPreviewServer(
      { outDir: rootA, basePath: '/', mountBasePath: false },
      { liveReload: true, sseKeepAliveMs: 0 },
    )
    const serverB = createStaticPreviewServer(
      { outDir: rootB, basePath: '/b/', mountBasePath: false },
      { liveReload: true, sseKeepAliveMs: 0 },
    )
    closeables.push(() => serverA.closeGracefully())
    closeables.push(() => serverB.closeGracefully())

    await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r))
    const portA = (serverA.address() as AddressInfo).port
    const portB = (serverB.address() as AddressInfo).port

    // HTML gets each server's own live-reload endpoint injected.
    const htmlA = await rawRequest(portA, '/')
    const htmlB = await rawRequest(portB, '/b/')
    expect(htmlA.body).toContain('"/__molecule_reload"')
    expect(htmlB.body).toContain('"/b/__molecule_reload"')

    const sseA = await connectSse(portA, '/__molecule_reload')
    const sseB = await connectSse(portB, '/b/__molecule_reload')
    closeables.push(async () => sseA.close())
    closeables.push(async () => sseB.close())

    await sseA.waitForText(': connected')
    await sseB.waitForText(': connected')
    expect(serverA.sseClientCount).toBe(1)
    expect(serverB.sseClientCount).toBe(1)

    // Notify serverA only -> sseA receives reload, sseB receives nothing!
    serverA.notifyReload({ data: 'build-a-1' })
    await sseA.waitForText('data: build-a-1')
    await new Promise((r) => setTimeout(r, 40))
    expect(sseB.chunks.join('')).not.toContain('build-a-1')

    // Notify serverB -> sseB receives its own event.
    serverB.notifyReload({ data: 'build-b-1' })
    await sseB.waitForText('data: build-b-1')
    expect(sseA.chunks.join('')).not.toContain('build-b-1')
  })

  it('redirects GET and HEAD / to basePath with 302 (preserving query strings), respects redirectRoot: false, and preserves 404/403 behavior', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist')
    const mounted = join(outDir, 'blog')
    await mkdir(mounted, { recursive: true })
    await writeFile(
      join(mounted, 'index.html'),
      '<!doctype html><html><body>Blog Home</body></html>',
    )
    await writeFile(join(mounted, '404.html'), '<!doctype html><html><body>Blog 404</body></html>')
    const outsideSecret = join(root, 'secret.txt')
    await writeFile(outsideSecret, 'TOP_SECRET')
    await symlink(outsideSecret, join(mounted, 'escape.txt'))

    // Default redirectRoot: true redirects GET and HEAD / to /blog/ (preserving query string).
    const server = createStaticPreviewServer({ outDir, basePath: '/blog/', mountBasePath: true })
    closeables.push(() => server.closeGracefully())
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo

    const getRoot = await rawRequest(port, '/', 'GET')
    expect(getRoot.status).toBe(302)
    expect(getRoot.headers.location).toBe('/blog/')

    const getRootQuery = await rawRequest(port, '/?tab=notes&v=2', 'GET')
    expect(getRootQuery.status).toBe(302)
    expect(getRootQuery.headers.location).toBe('/blog/?tab=notes&v=2')

    const headRoot = await rawRequest(port, '/', 'HEAD')
    expect(headRoot.status).toBe(302)
    expect(headRoot.headers.location).toBe('/blog/')
    expect(headRoot.body).toBe('')

    const headRootQuery = await rawRequest(port, '/?preview=1', 'HEAD')
    expect(headRootQuery.status).toBe(302)
    expect(headRootQuery.headers.location).toBe('/blog/?preview=1')
    expect(headRootQuery.body).toBe('')

    // Non-GET/HEAD requests to / must stay 404.
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await rawRequest(port, '/', method)
      expect(res.status, `${method} /`).toBe(404)
    }

    // Bare baseNoTrail still redirects 301 -> /blog/.
    const bareBase = await rawRequest(port, '/blog?x=1', 'GET')
    expect(bareBase.status).toBe(301)
    expect(bareBase.headers.location).toBe('/blog/?x=1')

    // Unrelated outside path stays 404; missing subpath serves custom 404.html.
    expect((await rawRequest(port, '/other/')).status).toBe(404)
    const missingSub = await rawRequest(port, '/blog/missing/')
    expect(missingSub.status).toBe(404)
    expect(missingSub.body).toContain('Blog 404')

    // Path traversal and symlink escapes stay 403.
    for (const badPath of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/blog/../secret.txt',
      '/blog/escape.txt',
    ]) {
      const res = await rawRequest(port, badPath)
      expect(res.status, badPath).toBe(403)
      expect(res.body).not.toContain('TOP_SECRET')
    }

    // Explicit redirectRoot: false returns 404 for GET and HEAD /.
    const noRedirectServer = createStaticPreviewServer(
      { outDir, basePath: '/blog/', mountBasePath: true },
      { redirectRoot: false },
    )
    closeables.push(() => noRedirectServer.closeGracefully())
    await new Promise<void>((r) => noRedirectServer.listen(0, '127.0.0.1', r))
    const noRedirectPort = (noRedirectServer.address() as AddressInfo).port

    expect((await rawRequest(noRedirectPort, '/', 'GET')).status).toBe(404)
    expect((await rawRequest(noRedirectPort, '/?tab=notes', 'GET')).status).toBe(404)
    expect((await rawRequest(noRedirectPort, '/', 'HEAD')).status).toBe(404)
    expect((await rawRequest(noRedirectPort, '/blog', 'GET')).status).toBe(301)
    expect((await rawRequest(noRedirectPort, '/blog/', 'GET')).status).toBe(200)
  })

  it('closes an unbound server cleanly without throwing a forceCloseTimer ReferenceError', async () => {
    const rawUnbound = http.createServer()
    await expect(closeServerGracefully(rawUnbound)).resolves.toBeUndefined()

    const root = await makeTempDir()
    const preview = createStaticPreviewServer({
      outDir: root,
      basePath: '/',
      mountBasePath: false,
    })
    await expect(preview.closeGracefully()).resolves.toBeUndefined()
  })
})

describe('startStaticDevServer', () => {
  it('binds 127.0.0.1, rebuilds on watched file changes, broadcasts SSE reload, and drains gracefully', async () => {
    const root = await makeTempDir()
    const postsDir = join(root, 'posts')
    const outDir = join(root, 'dist')
    await mkdir(postsDir, { recursive: true })
    await writeFile(join(postsDir, 'headline.txt'), 'Initial Headline')

    const site = resolveSiteConfig({
      rootDir: root,
      postsDir,
      outDir,
      title: 'Dev Test Site',
      loadDotEnv: false,
      env: {},
    })

    let buildCount = 0
    const runBuild = async (): Promise<number> => {
      const { readFile } = await import('node:fs/promises')
      const headline = (await readFile(join(postsDir, 'headline.txt'), 'utf8')).trim()
      await buildSite({
        site: { ...site, loadDotEnv: false, env: {} },
        render: {
          homePage: () => `<!doctype html><html><body><h1>${headline}</h1></body></html>\n`,
        },
        outputs: { rss: false, atom: false },
      })
      buildCount += 1
      return buildCount
    }

    const handle = await startStaticDevServer({
      site,
      build: runBuild,
      port: 0,
      debounceMs: 30,
      registerSignalHandlers: false,
      serverOptions: { sseKeepAliveMs: 0 },
    })
    closeables.push(() => handle.close())

    expect(handle.host).toBe('127.0.0.1')
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/`)
    expect(buildCount).toBe(1)

    const initial = await rawRequest(handle.port, '/')
    expect(initial.status).toBe(200)
    expect(initial.body).toContain('Initial Headline')
    expect(initial.body).toContain('data-molecule-live-reload')

    // Connect SSE client and edit watched source file -> triggers rebuild + SSE reload.
    const sse = await connectSse(handle.port, handle.liveReloadUrl!)
    closeables.push(async () => sse.close())
    await sse.waitForText(': connected')

    await writeFile(join(postsDir, 'headline.txt'), 'Updated Headline')
    await sse.waitForText('event: reload', 5_000)

    const updated = await rawRequest(handle.port, '/')
    expect(updated.status).toBe(200)
    expect(updated.body).toContain('Updated Headline')
    expect(buildCount).toBeGreaterThanOrEqual(2)

    await handle.close()
    expect(handle.server.sseClientCount).toBe(0)
  })

  it('drains an in-flight initial build before completing SIGTERM shutdown', async () => {
    const root = await makeTempDir()
    const site = resolveSiteConfig({
      rootDir: root,
      outDir: join(root, 'dist'),
      title: 'Drain Test Site',
      loadDotEnv: false,
      env: {},
    })

    let buildFinished = false
    let shutdownCompleted = false
    let shutdownSawBuildFinished = false
    let resolveBuild!: () => void
    let notifyBuildStarted!: () => void
    const startedPromise = new Promise<void>((r) => {
      notifyBuildStarted = r
    })
    const shutdownPromise = new Promise<void>((resolveShutdown) => {
      const startPromise = startStaticDevServer({
        site,
        port: 0,
        watch: true,
        registerSignalHandlers: true,
        shutdownDrainMs: 2_000,
        onSignalShutdownComplete: () => {
          shutdownCompleted = true
          shutdownSawBuildFinished = buildFinished
          resolveShutdown()
        },
        build: async () => {
          notifyBuildStarted()
          await new Promise<void>((r) => {
            resolveBuild = r
          })
          buildFinished = true
        },
      })
      void startPromise.catch((_error) => {
        // Expected rejection when SIGTERM closes the server before listen.
      })
    })

    await startedPromise
    process.emit('SIGTERM', 'SIGTERM')
    process.emit('SIGTERM', 'SIGTERM')
    await new Promise((r) => setTimeout(r, 40))
    expect(shutdownCompleted).toBe(false)

    resolveBuild()
    await shutdownPromise
    expect(shutdownCompleted).toBe(true)
    expect(shutdownSawBuildFinished).toBe(true)
  })

  it('unwinds watchers, server state, and signal handlers cleanly when listen fails on an occupied port', async () => {
    const root = await makeTempDir()
    const postsDir = join(root, 'posts')
    const outDir = join(root, 'dist')
    await mkdir(postsDir, { recursive: true })
    await mkdir(outDir, { recursive: true })
    await writeFile(join(postsDir, 'a.md'), '# A\n')

    const blocker = http.createServer((_req, res) => {
      res.writeHead(200)
      res.end('busy')
    })
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r))
    closeables.push(
      () =>
        new Promise<void>((resolveClose) => {
          blocker.close(() => resolveClose())
        }),
    )
    const occupiedPort = (blocker.address() as AddressInfo).port

    const sigtermBefore = process.listenerCount('SIGTERM')
    const sigintBefore = process.listenerCount('SIGINT')
    let rebuildCalls = 0

    const site = resolveSiteConfig({
      rootDir: root,
      postsDir,
      outDir,
      loadDotEnv: false,
      env: {},
    })

    await expect(
      startStaticDevServer({
        site,
        host: '127.0.0.1',
        port: occupiedPort,
        watch: true,
        debounceMs: 15,
        registerSignalHandlers: true,
        build: async () => {
          rebuildCalls += 1
        },
      }),
    ).rejects.toThrow(/EADDRINUSE/)

    // Signal handlers must have been removed by cleanup.
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
    expect(rebuildCalls).toBe(1)

    // Editing a watched file after failed startup must not trigger leaked watchers.
    await writeFile(join(postsDir, 'a.md'), '# Modified after failed startup\n')
    await new Promise((r) => setTimeout(r, 60))
    expect(rebuildCalls).toBe(1)
  })

  it('forwards redirectRoot on subpath dev servers (default 302 on GET/HEAD /, opt-out returns 404)', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist')
    const site = resolveSiteConfig({
      rootDir: root,
      outDir,
      basePath: '/blog/',
      mountBasePath: true,
      title: 'Subpath Dev Site',
      loadDotEnv: false,
      env: {},
    })
    const runBuild = async (): Promise<void> => {
      await buildSite({
        site: { ...site, loadDotEnv: false, env: {} },
        render: {
          homePage: () => '<!doctype html><html><body><h1>Subpath Blog</h1></body></html>\n',
        },
        outputs: { rss: false, atom: false },
      })
    }

    // Default redirectRoot: true redirects GET and HEAD / to /blog/ (preserving query string).
    const defaultHandle = await startStaticDevServer({
      site,
      build: runBuild,
      port: 0,
      watch: false,
      registerSignalHandlers: false,
      serverOptions: { sseKeepAliveMs: 0 },
    })
    closeables.push(() => defaultHandle.close())

    const rootGet = await rawRequest(defaultHandle.port, '/?mode=preview', 'GET')
    expect(rootGet.status).toBe(302)
    expect(rootGet.headers.location).toBe('/blog/?mode=preview')

    const rootHead = await rawRequest(defaultHandle.port, '/', 'HEAD')
    expect(rootHead.status).toBe(302)
    expect(rootHead.headers.location).toBe('/blog/')

    expect((await rawRequest(defaultHandle.port, '/', 'POST')).status).toBe(404)
    expect((await rawRequest(defaultHandle.port, '/other/', 'GET')).status).toBe(404)
    const blogHome = await rawRequest(defaultHandle.port, '/blog/', 'GET')
    expect(blogHome.status).toBe(200)
    expect(blogHome.body).toContain('Subpath Blog')

    // Opting out via top-level redirectRoot: false returns 404 for /.
    const disabledHandle = await startStaticDevServer({
      site,
      build: runBuild,
      port: 0,
      watch: false,
      redirectRoot: false,
      registerSignalHandlers: false,
      serverOptions: { sseKeepAliveMs: 0 },
    })
    closeables.push(() => disabledHandle.close())

    expect((await rawRequest(disabledHandle.port, '/', 'GET')).status).toBe(404)
    expect((await rawRequest(disabledHandle.port, '/', 'HEAD')).status).toBe(404)
    expect((await rawRequest(disabledHandle.port, '/blog/', 'GET')).status).toBe(200)
  })
})
