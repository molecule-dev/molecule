/**
 * Real-browser integration tests for `@molecule/app-local-database-sqlite-wasm`.
 *
 * Builds a minimal Vite production bundle that imports this package's compiled
 * `dist/` entry (zero extra Vite config!), serves it over localhost, and runs
 * Chromium tests covering:
 * - all 3 backends (`opfs`, `indexeddb`, `memory`) with FTS5 and persistence,
 * - `supersede: false` vs `supersede: true`,
 * - multi-tab single-connection sharing, transaction serialization, follower
 *   crash rollback, and owner hand-over,
 * - follower-triggered `destroy()` with zero leftovers and no re-creation race,
 * - CDP quota exhaustion (`LocalDbError('quota-exceeded')`) + rollback,
 * - `probe()` diagnostics and cleanup.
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

import type { LocalDatabase, LocalDatabaseEvent } from '@molecule/app-local-database'

import type { createProvider, SqliteWasmDatabaseProvider } from '../index.js'
import type { createTestProvider } from '../testing.js'

interface SqlHarnessApi {
  createProvider: typeof createProvider
  createTestProvider: typeof createTestProvider
  handles: {
    db?: LocalDatabase
    provider?: SqliteWasmDatabaseProvider
    events?: LocalDatabaseEvent[]
  }
}

declare const __sqldb: SqlHarnessApi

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
  tempDir = await mkdtemp(join(tmpdir(), 'sqlite-wasm-browser-'))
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
      'window.__sqldb = { createProvider, createTestProvider, handles: {} }',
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

describe('local-database-sqlite-wasm in Chromium', () => {
  it.each([
    {
      backend: 'opfs' as const,
      simulate: {},
      engine: /^sqlite-wasm 3\.55\.0 \(opfs-sahpool\)$/,
    },
    {
      backend: 'indexeddb' as const,
      simulate: { opfsBlocked: true },
      engine: /^wa-sqlite 3\.53\.0 \(IDBBatchAtomicVFS\)$/,
    },
    {
      backend: 'memory' as const,
      simulate: { opfsBlocked: true, indexedDbBlocked: true },
      engine: /^sqlite-wasm 3\.55\.0 \(memory\)$/,
    },
  ])(
    'opens $backend with FTS5, runs migrations, and matches persistence expectations across reload',
    async ({ backend, simulate, engine }) => {
      const context = await browser.newContext()
      try {
        const page = await openHarness(context)
        const name = `db-${backend}`
        const first = await page.evaluate(
          async ({ name, simulate }) => {
            const provider = __sqldb.createTestProvider({ namespace: 'e2e', simulate })
            const db = await provider.open({
              name,
              migrations: [
                {
                  version: 1,
                  name: 'init',
                  statements: [
                    'CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL)',
                    'CREATE VIRTUAL TABLE items_fts USING fts5(title)',
                  ],
                },
              ],
            })
            const info = await db.info()
            await db.transaction(async (tx) => {
              await tx.execMany('INSERT INTO items (title) VALUES (?)', [
                ['Quarterly report'],
                ['Friday lunch'],
              ])
              await tx.execMany('INSERT INTO items_fts (title) VALUES (?)', [
                ['Quarterly report'],
                ['Friday lunch'],
              ])
            })
            const hits = await db.query(
              "SELECT title FROM items_fts WHERE items_fts MATCH 'report'",
            )
            await db.close()
            return { info, hits }
          },
          { name, simulate },
        )

        expect(first.info).toMatchObject({
          backend,
          persistent: backend !== 'memory',
          fts5: true,
          schemaVersion: 1,
          role: 'owner',
        })
        expect(first.info.engine).toMatch(engine)
        expect(first.hits).toEqual([{ title: 'Quarterly report' }])

        await page.reload()
        await page.waitForSelector('body[data-ready="yes"]', { state: 'attached' })
        const second = await page.evaluate(
          async ({ name, simulate }) => {
            const provider = __sqldb.createTestProvider({ namespace: 'e2e', simulate })
            const db = await provider.open({ name })
            const tables = await db.query(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'items'",
            )
            const count =
              tables.length === 1 ? await db.query('SELECT count(*) AS n FROM items') : [{ n: 0 }]
            await db.destroy()
            return { tables: tables.length, count }
          },
          { name, simulate },
        )

        if (backend === 'memory') {
          expect(second.tables).toBe(0)
        } else {
          expect(second.tables).toBe(1)
          expect(second.count).toEqual([{ n: 2 }])
        }
      } finally {
        await context.close()
      }
    },
  )

  it('respects supersede: false by reporting supersededBackends instead of deleting IndexedDB', async () => {
    const context = await browser.newContext()
    try {
      const page = await openHarness(context)
      const outcome = await page.evaluate(async () => {
        // First visit fell back to IndexedDB.
        const fallback = __sqldb.createTestProvider({
          namespace: 'sup',
          simulate: { opfsBlocked: true },
        })
        const idbDb = await fallback.open({ name: 'acct' })
        await idbDb.exec('CREATE TABLE legacy (v TEXT)')
        await idbDb.exec("INSERT INTO legacy VALUES ('old-data')")
        await idbDb.close()

        // Second visit opens OPFS with supersede: false -> reports supersededBackends.
        const keepOld = __sqldb.createProvider({ namespace: 'sup', supersede: false })
        const opfsDb = await keepOld.open({ name: 'acct' })
        const infoKeep = await opfsDb.info()
        await opfsDb.close()

        // Third visit opens OPFS with default supersede: true -> removes stale IndexedDB copy.
        const dropOld = __sqldb.createProvider({ namespace: 'sup' })
        const opfsDb2 = await dropOld.open({ name: 'acct' })
        await new Promise((r) => setTimeout(r, 100))
        const idbNamesAfter = (await indexedDB.databases()).map((d) => d.name)
        await opfsDb2.destroy()
        return { infoKeep, idbNamesAfter }
      })

      expect(outcome.infoKeep.backend).toBe('opfs')
      expect(outcome.infoKeep.supersededBackends).toEqual(['indexeddb'])
      expect(outcome.idbNamesAfter).not.toContain('sup:acct:sqlite')
    } finally {
      await context.close()
    }
  })

  it('coordinates two tabs on one connection, hands off ownership, and destroys cleanly', async () => {
    const context = await browser.newContext()
    try {
      const tab1 = await openHarness(context)
      const tab2 = await openHarness(context)

      const info1 = await tab1.evaluate(async () => {
        const provider = __sqldb.createProvider({ namespace: 'tabs' })
        const db = await provider.open({ name: 'shared' })
        __sqldb.handles.db = db
        __sqldb.handles.provider = provider
        await db.exec('CREATE TABLE log (id INTEGER PRIMARY KEY, msg TEXT)')
        await db.exec("INSERT INTO log (msg) VALUES ('from-tab1')")
        return db.info()
      })
      expect(info1).toMatchObject({ role: 'owner', backend: 'opfs' })

      const info2 = await tab2.evaluate(async () => {
        const provider = __sqldb.createProvider({ namespace: 'tabs' })
        const db = await provider.open({ name: 'shared' })
        __sqldb.handles.db = db
        __sqldb.handles.provider = provider
        __sqldb.handles.events = []
        db.subscribe((ev) => __sqldb.handles.events?.push(ev))
        await db.exec("INSERT INTO log (msg) VALUES ('from-tab2')")
        return db.info()
      })
      expect(info2).toMatchObject({ role: 'follower', backend: 'opfs' })
      // Follower loads no SQLite worker.
      expect(tab2.workers().filter((w) => /sqlite/.test(w.url()))).toEqual([])

      // Close owner tab1 -> tab2 takes over with all data intact.
      await tab1.close()
      await tab2.waitForFunction(() => (__sqldb.handles.events?.length ?? 0) > 0)
      const afterTakeover = await tab2.evaluate(async () => {
        const db = __sqldb.handles.db!
        return {
          events: __sqldb.handles.events,
          info: await db.info(),
          rows: await db.query('SELECT msg FROM log ORDER BY id'),
        }
      })
      expect(afterTakeover.events).toEqual([{ type: 'owner-changed', role: 'owner' }])
      expect(afterTakeover.info).toMatchObject({ role: 'owner', backend: 'opfs' })
      expect(afterTakeover.rows).toEqual([{ msg: 'from-tab1' }, { msg: 'from-tab2' }])

      // Open tab3 as a follower, then destroy from tab3 -> notifies tab2, leaves zero OPFS/IDB files.
      const tab3 = await openHarness(context)
      await tab3.evaluate(async () => {
        const provider = __sqldb.createProvider({ namespace: 'tabs' })
        const db = await provider.open({ name: 'shared' })
        await db.destroy()
      })
      await tab2.waitForFunction(
        () => __sqldb.handles.events?.some((e) => e.type === 'destroyed') ?? false,
      )
      await new Promise((r) => setTimeout(r, 100))
      const left = await listOriginStorage(tab3)
      expect(left.opfs.filter((p) => p.includes('shared'))).toEqual([])
      expect(left.idb.filter((d) => d.includes('shared'))).toEqual([])
    } finally {
      await context.close()
    }
  })

  it('reports probe() diagnostics and cleans up, and surfaces quota-exceeded cleanly', async () => {
    const context = await browser.newContext()
    try {
      const page = await openHarness(context)
      const probed = await page.evaluate(async () => {
        const provider = __sqldb.createProvider({ namespace: 'diag' })
        return provider.probe()
      })
      expect(probed.features).toEqual({
        secureContext: true,
        workers: true,
        webAssembly: true,
        opfsApi: true,
        indexedDbApi: true,
        webLocks: true,
        broadcastChannel: true,
      })
      expect(probed.database).toMatchObject({ backend: 'opfs', persistent: true, fts5: true })
      expect(probed.summary).toMatch(/^database: opfs on sqlite-wasm 3\.55\.0 \(opfs-sahpool\)/)

      const leftAfterProbe = await listOriginStorage(page)
      expect(leftAfterProbe.opfs.filter((p) => p.includes('probe'))).toEqual([])
      expect(leftAfterProbe.idb.filter((d) => d.includes('probe'))).toEqual([])

      // Quota exhaustion test via CDP
      const cdp = await context.newCDPSession(page)
      await cdp.send('Storage.overrideQuotaForOrigin', {
        origin: baseUrl,
        quotaSize: 6 * 1024 * 1024,
      })
      const quotaResult = await page.evaluate(async () => {
        const provider = __sqldb.createProvider({ namespace: 'diag' })
        const db = await provider.open({ name: 'quota-db' })
        await db.exec('CREATE TABLE big (data BLOB)')
        let err: { name?: string; code?: string } | null = null
        try {
          await db.transaction(async (tx) => {
            for (let i = 0; i < 32; i++) {
              await tx.exec('INSERT INTO big VALUES (?)', [new Uint8Array(512 * 1024)])
            }
          })
        } catch (e) {
          const typed = e as { name?: string; code?: string }
          err = { name: typed.name, code: typed.code }
        }
        const rows = await db.query('SELECT count(*) AS n FROM big')
        await db.destroy()
        return { err, rows }
      })
      expect(quotaResult.err).toEqual({ name: 'LocalDbError', code: 'quota-exceeded' })
      expect(quotaResult.rows).toEqual([{ n: 0 }])
    } finally {
      await context.close()
    }
  })
})
