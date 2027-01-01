import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  computeWatchSourceRevision,
  isIgnoredCodeWatchPath,
  startStaticDevServer,
  type StaticPreviewStatus,
} from '../dev.js'
import { resolveSiteConfig } from '../index.js'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void>> = []

async function makeTempDir(prefix = 'mol-static-dev-reload-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const close = closeables.pop()!
    await close().catch((_error) => {
      // Test server may already be closed during teardown.
    })
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function httpGet(
  port: number,
  rawPath: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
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

async function waitForCondition<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 8_000,
  intervalMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw lastErr instanceof Error ? lastErr : new Error('Timed out waiting for condition')
}

async function scaffoldMiniGenerator(root: string): Promise<{
  srcDir: string
  postsDir: string
  publicDir: string
  outDir: string
  renderFile: string
  buildEntry: string
  postFile: string
}> {
  const srcDir = join(root, 'src')
  const postsDir = join(root, 'posts')
  const publicDir = join(root, 'public')
  const outDir = join(root, 'dist')
  await mkdir(srcDir, { recursive: true })
  await mkdir(postsDir, { recursive: true })
  await mkdir(publicDir, { recursive: true })

  const renderFile = join(srcDir, 'render.mjs')
  const buildEntry = join(srcDir, 'build.mjs')
  const postFile = join(postsDir, 'welcome.md')

  await writeFile(postFile, '# Initial Content\n')
  await writeFile(
    renderFile,
    [
      'export function renderPage(content) {',
      '  return `<!doctype html><html><head><title>Starter Title</title></head><body><main data-renderer="v1">${content}</main></body></html>\\n`',
      '}',
      '',
    ].join('\n'),
  )
  await writeFile(
    buildEntry,
    [
      "import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'",
      "import { join, resolve } from 'node:path'",
      "import { renderPage } from './render.mjs'",
      '',
      'const root = resolve(process.cwd())',
      "const content = readFileSync(join(root, 'posts', 'welcome.md'), 'utf8').trim()",
      'const html = renderPage(content)',
      'const stage = join(root, `.dist-staging-${process.pid}-${Date.now()}`)',
      "const outDir = join(root, 'dist')",
      'mkdirSync(stage, { recursive: true })',
      "writeFileSync(join(stage, 'index.html'), html)",
      'rmSync(outDir, { recursive: true, force: true })',
      'renameSync(stage, outDir)',
      "console.log('Built 1 files (1 posts) -> ' + outDir)",
      '',
    ].join('\n'),
  )
  return { srcDir, postsDir, publicDir, outDir, renderFile, buildEntry, postFile }
}

describe('isIgnoredCodeWatchPath & computeWatchSourceRevision', () => {
  it('ignores test files, declarations, and build output while watching renderer code', () => {
    const outDir = '/tmp/site/dist'
    expect(isIgnoredCodeWatchPath('/tmp/site/src/render.ts', outDir)).toBe(false)
    expect(isIgnoredCodeWatchPath('/tmp/site/src/site-hooks.ts', outDir)).toBe(false)
    expect(isIgnoredCodeWatchPath('/tmp/site/src/__tests__/build.test.ts', outDir)).toBe(true)
    expect(isIgnoredCodeWatchPath('/tmp/site/src/render.spec.ts', outDir)).toBe(true)
    expect(isIgnoredCodeWatchPath('/tmp/site/src/types.d.ts', outDir)).toBe(true)
    expect(isIgnoredCodeWatchPath('/tmp/site/dist/index.html', outDir)).toBe(true)
  })

  it('produces a different revision digest for same-length edits within the same millisecond', async () => {
    const root = await makeTempDir('mol-rev-digest-')
    const srcDir = join(root, 'src')
    await mkdir(srcDir, { recursive: true })
    const file = join(srcDir, 'render.ts')
    await writeFile(file, 'export const TITLE = "Alpha"\n')
    const revA = await computeWatchSourceRevision([srcDir], join(root, 'dist'))
    await writeFile(file, 'export const TITLE = "Bravo"\n')
    const revB = await computeWatchSourceRevision([srcDir], join(root, 'dist'))
    expect(revA).not.toBe(revB)
  })
})

describe('startStaticDevServer fresh code reload & preview revision status', () => {
  it('reloads renderer code edits without stale cached modules, keeps content edits serialized, and never reports failed rebuilds as current', async () => {
    const root = await makeTempDir('mol-dev-code-reload-')
    const { srcDir, postsDir, publicDir, outDir, renderFile, buildEntry, postFile } =
      await scaffoldMiniGenerator(root)

    // Intentionally capture an in-process initial build closure holding the starter render module
    // (the exact shape that previously overwrote dist/ back to starter HTML after code edits).
    const starterRenderUrl = `file://${renderFile}`
    const starterMod = (await import(starterRenderUrl)) as { renderPage: (c: string) => string }
    const inProcessBuild = async (): Promise<{ mode: 'in-process' }> => {
      const { readFile } = await import('node:fs/promises')
      const content = (await readFile(postFile, 'utf8')).trim()
      await mkdir(outDir, { recursive: true })
      await writeFile(join(outDir, 'index.html'), starterMod.renderPage(content))
      return { mode: 'in-process' }
    }

    const site = resolveSiteConfig({
      rootDir: root,
      postsDir,
      publicDir,
      outDir,
      loadDotEnv: false,
      env: {},
    })

    const rebuildErrors: string[] = []
    const handle = await startStaticDevServer({
      site,
      build: inProcessBuild,
      buildEntry,
      watch: true,
      watchDirs: [postsDir, publicDir],
      codeWatchDirs: [srcDir],
      debounceMs: 40,
      pollIntervalMs: 120,
      port: 0,
      registerSignalHandlers: false,
      serverOptions: { sseKeepAliveMs: 0 },
      onRebuildError: (err) => rebuildErrors.push(err instanceof Error ? err.message : String(err)),
    })
    closeables.push(() => handle.close())

    // 1. Initial status exposes build identity, active source revision, completed rebuild status, and serving root.
    const status1Res = await httpGet(handle.port, '/__molecule_preview_status')
    expect(status1Res.status).toBe(200)
    const status1 = JSON.parse(status1Res.body) as StaticPreviewStatus
    expect(status1.buildId).toMatch(/^b1-/)
    expect(status1.buildSequence).toBe(1)
    expect(status1.rebuildStatus).toBe('succeeded')
    expect(status1.isCurrent).toBe(true)
    expect(status1.completedBuildRevision).toBe(status1.activeSourceRevision)
    expect(status1.servingRoot).toBe(outDir)
    expect(status1.basePath).toBe('/')
    expect(status1.lastBuildError).toBeNull()

    const html1 = await httpGet(handle.port, '/')
    expect(html1.body).toContain('Starter Title')
    expect(html1.body).toContain('data-renderer="v1"')
    expect(html1.headers['x-molecule-build-id']).toBe(status1.buildId)

    // 2. Edit renderer code (src/render.mjs) -> must automatically execute fresh code, NOT cached starter module.
    await writeFile(
      renderFile,
      [
        'export function renderPage(content) {',
        '  return `<!doctype html><html><head><title>Updated Renderer v2</title></head><body><main data-renderer="v2">${content}</main></body></html>\\n`',
        '}',
        '',
      ].join('\n'),
    )

    const status2 = await waitForCondition(async () => {
      const res = await httpGet(handle.port, '/__molecule_preview_status')
      const parsed = JSON.parse(res.body) as StaticPreviewStatus
      return parsed.buildSequence >= 2 && parsed.isCurrent ? parsed : null
    })
    expect(status2.buildId).not.toBe(status1.buildId)
    expect(status2.completedBuildRevision).toBe(status2.activeSourceRevision)
    expect(status2.completedBuildRevision).not.toBe(status1.completedBuildRevision)
    expect(status2.rebuildStatus).toBe('succeeded')

    const html2 = await httpGet(handle.port, '/')
    expect(html2.body).toContain('Updated Renderer v2')
    expect(html2.body).toContain('data-renderer="v2"')
    expect(html2.body).not.toContain('Starter Title')

    // 3. Edit content independently AFTER code edit -> must stay on v2 renderer (never revert to cached starter!).
    await writeFile(postFile, '# Rapid Edit 1\n')
    await writeFile(postFile, '# Rapid Edit 2\n')
    await writeFile(postFile, '# Final Serialized Content\n')

    const status3 = await waitForCondition(async () => {
      const res = await httpGet(handle.port, '/__molecule_preview_status')
      const parsed = JSON.parse(res.body) as StaticPreviewStatus
      if (parsed.buildSequence <= status2.buildSequence || !parsed.isCurrent) return null
      const page = await httpGet(handle.port, '/')
      return page.body.includes('Final Serialized Content') ? parsed : null
    })
    expect(status3.isCurrent).toBe(true)
    expect(status3.rebuildStatus).toBe('succeeded')
    expect(status3.completedBuildRevision).not.toBe(status2.completedBuildRevision)
    const html3 = await httpGet(handle.port, '/')
    expect(html3.body).toContain('Updated Renderer v2')
    expect(html3.body).toContain('Final Serialized Content')
    expect(html3.body).not.toContain('Starter Title')

    // 4. Introduce a syntax/runtime failure in renderer -> failed rebuild MUST NEVER be reported as current.
    await writeFile(
      renderFile,
      'export function renderPage() { throw new Error("broken renderer boom") }\n',
    )

    const failedStatus = await waitForCondition(async () => {
      const res = await httpGet(handle.port, '/__molecule_preview_status')
      const parsed = JSON.parse(res.body) as StaticPreviewStatus
      return parsed.rebuildStatus === 'failed' ? parsed : null
    })
    expect(failedStatus.isCurrent).toBe(false)
    expect(failedStatus.buildId).toBe(status3.buildId)
    expect(failedStatus.completedBuildRevision).toBe(status3.completedBuildRevision)
    expect(failedStatus.activeSourceRevision).not.toBe(failedStatus.completedBuildRevision)
    expect(failedStatus.lastBuildError).toContain('broken renderer boom')
    expect(rebuildErrors.some((msg) => msg.includes('broken renderer boom'))).toBe(true)

    // 5. Fix renderer -> automatic recovery updates buildId, completedBuildRevision, and HTML.
    await writeFile(
      renderFile,
      [
        'export function renderPage(content) {',
        '  return `<!doctype html><html><head><title>Recovered Renderer v3</title></head><body><main data-renderer="v3">${content}</main></body></html>\\n`',
        '}',
        '',
      ].join('\n'),
    )

    const recoveredStatus = await waitForCondition(async () => {
      const res = await httpGet(handle.port, '/__molecule_preview_status')
      const parsed = JSON.parse(res.body) as StaticPreviewStatus
      return parsed.rebuildStatus === 'succeeded' &&
        parsed.isCurrent &&
        parsed.buildSequence > status3.buildSequence
        ? parsed
        : null
    })
    expect(recoveredStatus.lastBuildError).toBeNull()
    expect(recoveredStatus.completedBuildRevision).toBe(recoveredStatus.activeSourceRevision)
    const html4 = await httpGet(handle.port, '/')
    expect(html4.body).toContain('Recovered Renderer v3')
    expect(html4.body).toContain('Final Serialized Content')
  }, 20_000)

  it('serves preview status on both mounted basePath and root /__molecule_preview_status for subpath sites', async () => {
    const root = await makeTempDir('mol-dev-subpath-status-')
    const outDir = join(root, 'dist')
    const postsDir = join(root, 'posts')
    await mkdir(join(outDir, 'docs'), { recursive: true })
    await mkdir(postsDir, { recursive: true })
    await writeFile(join(postsDir, 'intro.md'), '# Intro\n')
    await writeFile(
      join(outDir, 'docs', 'index.html'),
      '<!doctype html><html><body>Docs</body></html>',
    )

    const site = resolveSiteConfig({
      rootDir: root,
      postsDir,
      outDir,
      basePath: '/docs/',
      mountBasePath: true,
      loadDotEnv: false,
      env: {},
    })

    const handle = await startStaticDevServer({
      site,
      build: async () => undefined,
      watch: false,
      port: 0,
      registerSignalHandlers: false,
      serverOptions: { sseKeepAliveMs: 0 },
    })
    closeables.push(() => handle.close())

    const mountedRes = await httpGet(handle.port, '/docs/__molecule_preview_status')
    expect(mountedRes.status).toBe(200)
    const rootRes = await httpGet(handle.port, '/__molecule_preview_status')
    expect(rootRes.status).toBe(200)
    const parsed = JSON.parse(rootRes.body) as StaticPreviewStatus
    expect(parsed.basePath).toBe('/docs/')
    expect(parsed.servingRoot).toBe(join(outDir, 'docs'))
    expect(parsed.isCurrent).toBe(true)
  })
})
