import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'vite'
import { describe, expect, it, vi } from 'vitest'

import { createDefaultViteConfig, createFrameworkViteConfig, globToRegExp } from '../index.js'

const branding = {
  APP_NAME: 'Offline Mail',
  APP_DESCRIPTION: 'Offline mail client',
  BRAND_COLOR: '#1e3a8a',
}

describe('PWA worker and WebAssembly precaching', () => {
  it('converts relative precache globs to exact asset matchers', () => {
    const sqliteWorker = globToRegExp('**/*sqlite-wasm.worker*.js')
    const sqliteWasm = globToRegExp('**/*sqlite3*.wasm')
    const braceGlob = globToRegExp('assets/*.{js,wasm}')

    expect(sqliteWorker.test('assets/sqlite-wasm.worker-Ab12.js')).toBe(true)
    expect(sqliteWorker.test('_app/immutable/assets/sqlite-wasm.worker-Ab12.js')).toBe(true)
    expect(sqliteWorker.test('assets/wa-sqlite.worker-Ab12.js')).toBe(false)

    expect(sqliteWasm.test('assets/sqlite3-Xy34.wasm')).toBe(true)
    expect(sqliteWasm.test('assets/wa-sqlite-async-Zz99.wasm')).toBe(false)

    expect(braceGlob.test('assets/foo.wasm')).toBe(true)
    expect(braceGlob.test('assets/foo.js')).toBe(true)
    expect(braceGlob.test('assets/nested/foo.wasm')).toBe(false)
  })

  it('precaches worker chunks and .wasm assets declared via explicit pwa options and appends runtimeCaching', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pwa-explicit-worker-'))
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }))
      await writeFile(
        join(root, 'index.html'),
        '<head></head><body><script type="module" src="/entry.js"></script></body>',
      )
      const wasmPayload = new Uint8Array(8192)
      wasmPayload.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
      await writeFile(join(root, 'primary.wasm'), wasmPayload)
      await writeFile(join(root, 'fallback.wasm'), wasmPayload)
      await writeFile(
        join(root, 'primary.worker.js'),
        "const u = new URL('./primary.wasm', import.meta.url).href\nself.postMessage(u)\n",
      )
      await writeFile(
        join(root, 'fallback.worker.js'),
        "const u = new URL('./fallback.wasm', import.meta.url).href\nself.postMessage(u)\n",
      )
      await writeFile(
        join(root, 'entry.js'),
        [
          "export const makePrimary = () => new Worker(new URL('./primary.worker.js', import.meta.url), { type: 'module' })",
          "export const makeFallback = () => new Worker(new URL('./fallback.worker.js', import.meta.url), { type: 'module' })",
          'window.__make = [makePrimary, makeFallback]',
        ].join('\n'),
      )

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
      let config
      try {
        config = createDefaultViteConfig(branding, {
          pwa: {
            precache: ['**/*primary.worker*.js', /primary.*\.wasm$/],
            runtimeCaching: [
              {
                urlPattern: /fallback.*\.(?:js|wasm)$/,
                handler: 'CacheFirst',
                options: { cacheName: 'fallback-wasm' },
              },
            ],
            maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
          },
        })
      } finally {
        cwd.mockRestore()
      }

      await build({ ...config, configFile: false, root, logLevel: 'silent' })

      const assets = await readdir(join(root, 'dist/assets'))
      const primaryWorker = assets.find((f) => /primary\.worker.*\.js$/.test(f))
      const primaryWasm = assets.find((f) => /primary.*\.wasm$/.test(f))
      const fallbackWorker = assets.find((f) => /fallback\.worker.*\.js$/.test(f))
      const fallbackWasm = assets.find((f) => /fallback.*\.wasm$/.test(f))
      expect(primaryWorker).toBeDefined()
      expect(primaryWasm).toBeDefined()
      expect(fallbackWorker).toBeDefined()
      expect(fallbackWasm).toBeDefined()

      const sw = await readFile(join(root, 'dist/sw.js'), 'utf8')
      const precached = new Set([...sw.matchAll(/"?url"?:\s*"([^"]+)"/g)].map((match) => match[1]))

      expect(precached.has(`assets/${primaryWorker}`)).toBe(true)
      expect(precached.has(`assets/${primaryWasm}`)).toBe(true)
      expect(precached.has(`assets/${fallbackWorker}`)).toBe(false)
      expect(precached.has(`assets/${fallbackWasm}`)).toBe(false)
      expect(sw).toContain('fallback-wasm')
      expect(sw).toContain('CacheFirst')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('automatically precaches workers and .wasm declared by installed @molecule/* packages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pwa-auto-molecule-'))
    try {
      const dbPkg = join(root, 'node_modules/@molecule/app-local-database-sqlite-wasm')
      const blobPkg = join(root, 'node_modules/@molecule/app-local-blob-store-web')
      await mkdir(join(dbPkg, 'dist'), { recursive: true })
      await mkdir(join(blobPkg, 'dist'), { recursive: true })

      await writeFile(
        join(dbPkg, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-local-database-sqlite-wasm',
          type: 'module',
          exports: './dist/index.js',
          molecule: {
            pwaPrecache: ['**/*sqlite-wasm.worker*.js', '**/*sqlite3*.wasm'],
            pwaRuntimeCaching: [
              {
                urlPattern: 'wa-sqlite.*\\.(?:js|wasm)$',
                handler: 'CacheFirst',
                cacheName: 'molecule-sqlite-fallback',
              },
            ],
          },
        }),
      )
      const wasmPayload = new Uint8Array(8192)
      wasmPayload.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
      await writeFile(join(dbPkg, 'dist/sqlite3.wasm'), wasmPayload)
      await writeFile(join(dbPkg, 'dist/wa-sqlite-async.wasm'), wasmPayload)
      await writeFile(
        join(dbPkg, 'dist/sqlite-wasm.worker.js'),
        "self.postMessage(new URL('./sqlite3.wasm', import.meta.url).href)\n",
      )
      await writeFile(
        join(dbPkg, 'dist/wa-sqlite.worker.js'),
        "self.postMessage(new URL('./wa-sqlite-async.wasm', import.meta.url).href)\n",
      )
      await writeFile(
        join(dbPkg, 'dist/index.js'),
        [
          "export const openPrimary = () => new Worker(new URL('./sqlite-wasm.worker.js', import.meta.url), { type: 'module' })",
          "export const openFallback = () => new Worker(new URL('./wa-sqlite.worker.js', import.meta.url), { type: 'module' })",
        ].join('\n'),
      )

      await writeFile(
        join(blobPkg, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-local-blob-store-web',
          type: 'module',
          exports: './dist/index.js',
          molecule: {
            pwaPrecache: ['**/*blob.worker*.js'],
          },
        }),
      )
      await writeFile(join(blobPkg, 'dist/blob.worker.js'), "self.postMessage('blob-ready')\n")
      await writeFile(
        join(blobPkg, 'dist/index.js'),
        "export const openBlobs = () => new Worker(new URL('./blob.worker.js', import.meta.url), { type: 'module' })\n",
      )

      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'app',
          type: 'module',
          dependencies: {
            '@molecule/app-local-database-sqlite-wasm': '1.0.0',
            '@molecule/app-local-blob-store-web': '1.0.0',
          },
        }),
      )
      await writeFile(
        join(root, 'index.html'),
        '<head></head><body><script type="module" src="/entry.js"></script></body>',
      )
      await writeFile(
        join(root, 'entry.js'),
        [
          "import { openPrimary, openFallback } from '@molecule/app-local-database-sqlite-wasm'",
          "import { openBlobs } from '@molecule/app-local-blob-store-web'",
          'window.__local = { openPrimary, openFallback, openBlobs }',
        ].join('\n'),
      )

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
      let config
      try {
        // Zero app-side PWA config required!
        config = createDefaultViteConfig(branding)
      } finally {
        cwd.mockRestore()
      }

      await build({ ...config, configFile: false, root, logLevel: 'silent' })

      const assets = await readdir(join(root, 'dist/assets'))
      const sqliteWorker = assets.find((f) => /sqlite-wasm\.worker.*\.js$/.test(f))
      const sqliteWasm = assets.find((f) => /sqlite3.*\.wasm$/.test(f))
      const blobWorker = assets.find((f) => /blob\.worker.*\.js$/.test(f))
      const waWorker = assets.find((f) => /wa-sqlite\.worker.*\.js$/.test(f))
      const waWasm = assets.find((f) => /wa-sqlite-async.*\.wasm$/.test(f))

      expect(sqliteWorker).toBeDefined()
      expect(sqliteWasm).toBeDefined()
      expect(blobWorker).toBeDefined()
      expect(waWorker).toBeDefined()
      expect(waWasm).toBeDefined()

      const sw = await readFile(join(root, 'dist/sw.js'), 'utf8')
      const precached = new Set([...sw.matchAll(/"?url"?:\s*"([^"]+)"/g)].map((match) => match[1]))

      expect(precached.has(`assets/${sqliteWorker}`)).toBe(true)
      expect(precached.has(`assets/${sqliteWasm}`)).toBe(true)
      expect(precached.has(`assets/${blobWorker}`)).toBe(true)
      expect(precached.has(`assets/${waWorker}`)).toBe(false)
      expect(precached.has(`assets/${waWasm}`)).toBe(false)
      expect(sw).toContain('molecule-sqlite-fallback')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('precaches dynamically imported JS chunks of packages declaring molecule.pwaPrecache without precaching unrelated lazy routes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pwa-lazy-provider-'))
    try {
      const dbPkg = join(root, 'node_modules/@molecule/app-local-database-sqlite-wasm')
      const blobPkg = join(root, 'node_modules/@molecule/app-local-blob-store-web')
      await mkdir(join(dbPkg, 'dist'), { recursive: true })
      await mkdir(join(blobPkg, 'dist'), { recursive: true })

      await writeFile(
        join(dbPkg, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-local-database-sqlite-wasm',
          type: 'module',
          exports: './dist/index.js',
          molecule: {
            pwaPrecache: ['**/*sqlite-wasm.worker*.js', '**/*sqlite3*.wasm'],
            pwaRuntimeCaching: [
              {
                urlPattern: 'wa-sqlite.*\\.(?:js|wasm)$',
                handler: 'CacheFirst',
                cacheName: 'molecule-sqlite-fallback',
              },
            ],
          },
        }),
      )
      const wasmPayload = new Uint8Array(8192)
      wasmPayload.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
      await writeFile(join(dbPkg, 'dist/sqlite3.wasm'), wasmPayload)
      await writeFile(join(dbPkg, 'dist/wa-sqlite-async.wasm'), wasmPayload)
      await writeFile(
        join(dbPkg, 'dist/sqlite-wasm.worker.js'),
        "self.postMessage(new URL('./sqlite3.wasm', import.meta.url).href)\n",
      )
      await writeFile(
        join(dbPkg, 'dist/wa-sqlite.worker.js'),
        "self.postMessage(new URL('./wa-sqlite-async.wasm', import.meta.url).href)\n",
      )
      await writeFile(
        join(dbPkg, 'dist/index.js'),
        [
          "export const marker = 'SQLITE_WASM_PROVIDER_CHUNK'",
          "export const openPrimary = () => new Worker(new URL('./sqlite-wasm.worker.js', import.meta.url), { type: 'module' })",
          "export const openFallback = () => new Worker(new URL('./wa-sqlite.worker.js', import.meta.url), { type: 'module' })",
        ].join('\n'),
      )

      await writeFile(
        join(blobPkg, 'package.json'),
        JSON.stringify({
          name: '@molecule/app-local-blob-store-web',
          type: 'module',
          exports: './dist/index.js',
          molecule: {
            pwaPrecache: ['**/*blob.worker*.js'],
          },
        }),
      )
      await writeFile(join(blobPkg, 'dist/blob.worker.js'), "self.postMessage('blob-ready')\n")
      await writeFile(
        join(blobPkg, 'dist/index.js'),
        [
          "export const marker = 'BLOB_STORE_PROVIDER_CHUNK'",
          "export const openBlobs = () => new Worker(new URL('./blob.worker.js', import.meta.url), { type: 'module' })",
        ].join('\n'),
      )

      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'app',
          type: 'module',
          dependencies: {
            '@molecule/app-local-database-sqlite-wasm': '1.0.0',
            '@molecule/app-local-blob-store-web': '1.0.0',
          },
        }),
      )
      await writeFile(
        join(root, 'index.html'),
        '<head></head><body><script type="module" src="/entry.js"></script></body>',
      )
      await writeFile(
        join(root, 'lazy-page.js'),
        "export const pageMarker = 'UNRELATED_LAZY_PAGE_CHUNK'\n",
      )
      await writeFile(
        join(root, 'entry.js'),
        [
          "window.__loadDb = () => import('@molecule/app-local-database-sqlite-wasm')",
          "window.__loadBlobs = () => import('@molecule/app-local-blob-store-web')",
          "window.__loadPage = () => import('./lazy-page.js')",
        ].join('\n'),
      )

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
      let config
      try {
        config = createDefaultViteConfig(branding)
      } finally {
        cwd.mockRestore()
      }

      await build({ ...config, configFile: false, root, logLevel: 'silent' })

      const assets = await readdir(join(root, 'dist/assets'))
      const jsChunks = assets.filter((f) => f.endsWith('.js'))
      const findChunkContaining = async (needle: string): Promise<string | undefined> => {
        for (const file of jsChunks) {
          const text = await readFile(join(root, 'dist/assets', file), 'utf8')
          if (text.includes(needle)) return file
        }
        return undefined
      }

      const dbChunk = await findChunkContaining('SQLITE_WASM_PROVIDER_CHUNK')
      const blobChunk = await findChunkContaining('BLOB_STORE_PROVIDER_CHUNK')
      const lazyPageChunk = await findChunkContaining('UNRELATED_LAZY_PAGE_CHUNK')
      const sqliteWorker = assets.find((f) => /sqlite-wasm\.worker.*\.js$/.test(f))
      const sqliteWasm = assets.find((f) => /sqlite3.*\.wasm$/.test(f))
      const blobWorker = assets.find((f) => /blob\.worker.*\.js$/.test(f))
      const waWorker = assets.find((f) => /wa-sqlite\.worker.*\.js$/.test(f))
      const waWasm = assets.find((f) => /wa-sqlite-async.*\.wasm$/.test(f))

      expect(dbChunk).toBeDefined()
      expect(blobChunk).toBeDefined()
      expect(lazyPageChunk).toBeDefined()
      expect(sqliteWorker).toBeDefined()
      expect(sqliteWasm).toBeDefined()
      expect(blobWorker).toBeDefined()

      const sw = await readFile(join(root, 'dist/sw.js'), 'utf8')
      const precached = new Set([...sw.matchAll(/"?url"?:\s*"([^"]+)"/g)].map((match) => match[1]))

      // Both lazy provider chunks + their workers & sqlite3.wasm are automatically precached!
      expect(precached.has(`assets/${dbChunk}`)).toBe(true)
      expect(precached.has(`assets/${blobChunk}`)).toBe(true)
      expect(precached.has(`assets/${sqliteWorker}`)).toBe(true)
      expect(precached.has(`assets/${sqliteWasm}`)).toBe(true)
      expect(precached.has(`assets/${blobWorker}`)).toBe(true)

      // Unrelated lazy page chunk and on-demand wa-sqlite fallback stay out of precache!
      expect(precached.has(`assets/${lazyPageChunk}`)).toBe(false)
      expect(precached.has(`assets/${waWorker}`)).toBe(false)
      expect(precached.has(`assets/${waWasm}`)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('rejects malformed molecule.pwaPrecache or molecule.pwaRuntimeCaching metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pwa-invalid-meta-'))
    try {
      const badPkg = join(root, 'node_modules/@molecule/app-bad-pwa')
      await mkdir(badPkg, { recursive: true })
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', dependencies: { '@molecule/app-bad-pwa': '1.0.0' } }),
      )

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
      try {
        await writeFile(
          join(badPkg, 'package.json'),
          JSON.stringify({ name: '@molecule/app-bad-pwa', molecule: { pwaPrecache: '**/*.wasm' } }),
        )
        expect(() => createFrameworkViteConfig(branding, { plugins: [] })).toThrow(
          /molecule\.pwaPrecache must be a list/,
        )

        await writeFile(
          join(badPkg, 'package.json'),
          JSON.stringify({
            name: '@molecule/app-bad-pwa',
            molecule: { pwaRuntimeCaching: [{ urlPattern: '[unclosed', handler: 'CacheFirst' }] },
          }),
        )
        expect(() => createFrameworkViteConfig(branding, { plugins: [] })).toThrow(
          /not a valid RegExp/,
        )

        await writeFile(
          join(badPkg, 'package.json'),
          JSON.stringify({
            name: '@molecule/app-bad-pwa',
            molecule: { pwaRuntimeCaching: [{ urlPattern: 'foo', handler: 'BogusHandler' }] },
          }),
        )
        expect(() => createFrameworkViteConfig(branding, { plugins: [] })).toThrow(
          /must specify \{ urlPattern: string, handler: WorkboxHandler/,
        )
      } finally {
        cwd.mockRestore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('precaches dynamically imported app chunks when pwa.precacheAppChunks is true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pwa-app-chunks-'))
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }))
      await writeFile(
        join(root, 'index.html'),
        '<head></head><body><script type="module" src="/entry.js"></script></body>',
      )
      await writeFile(join(root, 'settings.js'), 'export const settings = "offline-settings"\n')
      await writeFile(
        join(root, 'entry.js'),
        "export const openSettings = () => import('./settings.js')\nwindow.__open = openSettings\n",
      )

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root)
      let config
      try {
        config = createFrameworkViteConfig(branding, {
          plugins: [],
          pwa: { precacheAppChunks: true },
          releaseNotes: false,
          pushHandler: false,
        })
      } finally {
        cwd.mockRestore()
      }

      await build({ ...config, configFile: false, root, logLevel: 'silent' })
      const assets = await readdir(join(root, 'dist/assets'))
      const settingsChunk = assets.find((f) => /settings.*\.js$/.test(f))
      expect(settingsChunk).toBeDefined()

      const sw = await readFile(join(root, 'dist/sw.js'), 'utf8')
      const precached = new Set([...sw.matchAll(/"?url"?:\s*"([^"]+)"/g)].map((match) => match[1]))
      expect(precached.has(`assets/${settingsChunk}`)).toBe(true)
      expect(sw).not.toContain('push-sw.js')
      const distFiles = await readdir(join(root, 'dist'))
      expect(distFiles).not.toContain('push-sw.js')
      expect(distFiles).not.toContain('release-notes.json')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('allows disabling pwa, releaseNotes, registerPwa, and pushHandler independently', () => {
    const config = createDefaultViteConfig(branding, {
      pwa: false,
      registerPwa: false,
      releaseNotes: false,
      pushHandler: false,
    })
    const pluginNames = (config.plugins ?? [])
      .flat(3)
      .filter((p): p is { name: string } => Boolean(p && typeof p === 'object' && 'name' in p))
      .map((p) => p.name)
    expect(pluginNames).not.toContain('vite-plugin-pwa')
    expect(pluginNames).not.toContain('molecule:pwa-registration')
    expect(pluginNames).not.toContain('molecule:precache-page-load')
    expect(pluginNames).not.toContain('molecule:push-sw')
    expect(pluginNames).not.toContain('molecule:release-notes')
  })
})
