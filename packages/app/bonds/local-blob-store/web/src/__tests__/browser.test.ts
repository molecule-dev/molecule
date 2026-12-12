/**
 * Real-browser integration tests for `@molecule/app-local-blob-store-web`.
 *
 * Builds a minimal Vite production bundle that imports this package's compiled
 * `dist/` entry (zero extra Vite config!), serves it over localhost (a secure
 * context), and exercises OPFS, OPFS copy-fallback (`disableOpfsMove`),
 * IndexedDB fallback, unavailable rejection, streaming writes, reload
 * persistence, destroy cleanup, and CDP quota exhaustion in Chromium.
 *
 * @module
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { type Browser, type BrowserContext, chromium, type Page } from '@playwright/test'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { createProvider } from '../index.js'
import type { createTestProvider } from '../testing.js'

interface BlobHarnessApi {
  createProvider: typeof createProvider
  createTestProvider: typeof createTestProvider
}

declare const __blobs: BlobHarnessApi

const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
}

let tempDir: string
let server: Server
let baseUrl: string
let browser: Browser

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'blob-web-browser-'))
  await mkdir(tempDir, { recursive: true })
  await writeFile(
    join(tempDir, 'index.html'),
    '<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>',
  )
  await writeFile(
    join(tempDir, 'main.js'),
    [
      `import { createProvider } from ${JSON.stringify(join(pkgRoot, 'dist/index.js'))}`,
      `import { createTestProvider } from ${JSON.stringify(join(pkgRoot, 'dist/testing.js'))}`,
      'window.__blobs = { createProvider, createTestProvider }',
      'document.body.dataset.ready = "yes"',
    ].join('\n'),
  )

  await build({
    configFile: false,
    root: tempDir,
    logLevel: 'silent',
    build: { outDir: join(tempDir, 'dist'), emptyOutDir: true },
  })

  const distDir = join(tempDir, 'dist')
  server = createServer(async (req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
    const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '')
    try {
      const body = await readFile(join(distDir, rel))
      res.writeHead(200, { 'Content-Type': MIME[extname(rel)] ?? 'application/octet-stream' })
      res.end(body)
    } catch (_error) {
      res.writeHead(404)
      res.end('Not found')
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`
  browser = await chromium.launch()
})

afterAll(async () => {
  await browser?.close()
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

async function openHarness(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()
  await page.goto(baseUrl)
  await page.waitForSelector('body[data-ready="yes"]', { state: 'attached' })
  return page
}

async function listOriginStorage(page: Page): Promise<{ opfs: string[]; idb: string[] }> {
  return page.evaluate(async () => {
    const opfs: string[] = []
    const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      for await (const entry of (
        dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }
      ).values()) {
        opfs.push(`${prefix}${entry.name}`)
        if (entry.kind === 'directory') {
          await walk(entry as FileSystemDirectoryHandle, `${prefix}${entry.name}/`)
        }
      }
    }
    await walk(await navigator.storage.getDirectory(), '')
    const idb = (await indexedDB.databases()).map((d) => d.name ?? '').sort()
    return { opfs: opfs.sort(), idb }
  })
}

describe('local-blob-store-web in Chromium', () => {
  it.each([
    { label: 'opfs', backend: 'opfs', simulate: {} },
    {
      label: 'opfs (copy fallback without move)',
      backend: 'opfs',
      simulate: { disableOpfsMove: true },
    },
    { label: 'indexeddb fallback', backend: 'indexeddb', simulate: { opfsBlocked: true } },
  ])(
    'puts, streams, verifies hash, reloads, and destroys on $label',
    async ({ backend, simulate }) => {
      const context = await browser.newContext()
      try {
        const page = await openHarness(context)
        const name = `acct-${backend}-${simulate.disableOpfsMove ? 'copy' : 'std'}`

        const result = await page.evaluate(
          async ({ name, simulate }) => {
            const provider = __blobs.createTestProvider({ namespace: 'testapp', simulate })
            const store = await provider.open({ name })
            const info = await store.info()

            const MB = 1024 * 1024
            const bytes = new Uint8Array(4 * MB)
            for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 251
            bytes[bytes.length - 1] = 77

            const digest = async (buf: ArrayBuffer): Promise<string> =>
              Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) =>
                b.toString(16).padStart(2, '0'),
              ).join('')

            const want = await digest(bytes.buffer)
            const putBlob = await store.put('attachment-1', new Blob([bytes]))
            const gotBlob = await store.get('attachment-1')
            const gotHash = gotBlob ? await digest(await gotBlob.arrayBuffer()) : null

            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                for (let at = 0; at < bytes.length; at += 1500 * 1024 + 13) {
                  controller.enqueue(
                    bytes.subarray(at, Math.min(bytes.length, at + 1500 * 1024 + 13)),
                  )
                }
                controller.close()
              },
            })
            const putStream = await store.put('Streamed Attachment (2).bin', stream)
            const readStream = await store.stream('Streamed Attachment (2).bin')
            const reader = readStream!.getReader()
            const parts: Uint8Array[] = []
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              parts.push(value)
            }
            const streamHash = await digest(await new Blob(parts as BlobPart[]).arrayBuffer())

            let sent = false
            const broken = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent) controller.error(new Error('stream lost'))
                else controller.enqueue(new Uint8Array(512 * 1024))
                sent = true
              },
            })
            const brokenErr = await store.put('broken', broken).then(
              () => 'stored',
              (e: Error) => e.message,
            )

            const usage = await store.usage()
            const hasBroken = await store.has('broken')
            await store.close()
            return {
              info,
              want,
              putBlob,
              gotHash,
              putStream,
              streamHash,
              brokenErr,
              hasBroken,
              usage,
            }
          },
          { name, simulate },
        )

        const size = 4 * 1024 * 1024
        expect(result.info).toMatchObject({ backend, persistent: true })
        expect(result.putBlob).toEqual({ size })
        expect(result.gotHash).toBe(result.want)
        expect(result.putStream).toEqual({ size })
        expect(result.streamHash).toBe(result.want)
        expect(result.brokenErr).toBe('stream lost')
        expect(result.hasBroken).toBe(false)
        expect(result.usage).toEqual({ count: 2, bytes: 2 * size })

        await page.reload()
        await page.waitForSelector('body[data-ready="yes"]', { state: 'attached' })

        const afterReload = await page.evaluate(
          async ({ name, simulate }) => {
            const provider = __blobs.createTestProvider({ namespace: 'testapp', simulate })
            const store = await provider.open({ name })
            const usage = await store.usage()
            await store.close()
            await provider.destroy(name)
            return usage
          },
          { name, simulate },
        )

        expect(afterReload).toEqual({ count: 2, bytes: 2 * size })
        const left = await listOriginStorage(page)
        expect(left.opfs.filter((p) => p.includes(name))).toEqual([])
        expect(left.idb.filter((d) => d.includes(name))).toEqual([])
      } finally {
        await context.close()
      }
    },
  )

  it('rejects open() with LocalBlobError(unavailable) when no durable backend opens', async () => {
    const context = await browser.newContext()
    try {
      const page = await openHarness(context)
      const outcome = await page.evaluate(async () => {
        const provider = __blobs.createTestProvider({
          namespace: 'testapp',
          simulate: { opfsBlocked: true, indexedDbBlocked: true },
        })
        return provider.open({ name: 'blocked' }).then(
          () => ({ ok: true }),
          (e: { name?: string; code?: string; message?: string }) => ({
            ok: false,
            name: e.name,
            code: e.code,
            message: e.message,
          }),
        )
      })
      expect(outcome).toMatchObject({ ok: false, name: 'LocalBlobError', code: 'unavailable' })
    } finally {
      await context.close()
    }
  })

  it('throws LocalBlobError(quota-exceeded) and leaves no partial key when quota is hit', async () => {
    const context = await browser.newContext()
    try {
      const page = await openHarness(context)
      const cdp = await context.newCDPSession(page)
      await cdp.send('Storage.overrideQuotaForOrigin', {
        origin: baseUrl,
        quotaSize: 6 * 1024 * 1024,
      })

      const outcome = await page.evaluate(async () => {
        const provider = __blobs.createProvider({ namespace: 'testapp' })
        const store = await provider.open({ name: 'quota-test' })
        let err: { name?: string; code?: string } | null = null
        let written = 0
        for (; written < 8 && !err; written++) {
          try {
            await store.put(`k-${written}`, new Blob([new Uint8Array(4 * 1024 * 1024)]))
          } catch (e) {
            const typed = e as { name?: string; code?: string }
            err = { name: typed.name, code: typed.code }
          }
        }
        const failedKey = `k-${written - 1}`
        const hasFailed = await store.has(failedKey)
        const usage = await store.usage()
        await store.destroy()
        return { err, hasFailed, written, usage }
      })

      expect(outcome.err).toEqual({ name: 'LocalBlobError', code: 'quota-exceeded' })
      expect(outcome.hasFailed).toBe(false)
      expect(outcome.usage).toEqual({
        count: outcome.written - 1,
        bytes: (outcome.written - 1) * 4 * 1024 * 1024,
      })
    } finally {
      await context.close()
    }
  })
})
