import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, delimiter } from 'node:path'
import { pathToFileURL } from 'node:url'

const env = process.env
const modules = env.MOLECULE_TEST_MLCL
  ? resolve(env.MOLECULE_TEST_MLCL, 'node_modules')
  : resolve(env.NODE_PATH?.split(delimiter)[0] || 'node_modules')
const cwd = process.cwd()
const input =
  process.argv[2] && process.argv[2] !== '--check'
    ? JSON.parse(await readFile(resolve(process.argv[2]), 'utf8'))
    : {
        name: 'Swift Reader',
        vite: "import {createDefaultViteConfig} from '@molecule/app-vite-config-default'\nexport default createDefaultViteConfig({APP_NAME:'Swift Reader', APP_DESCRIPTION:'Offline reader', BRAND_COLOR:'var(--color-primary)'},{pwa:{precache:['offline/*.wasm','assets/workbox-window*.js']}})",
        worker:
          "import { setupDefaultServiceWorker } from '@molecule/app-service-worker-default'\nsetupDefaultServiceWorker(self, self.__WB_MANIFEST, {navigationFallback:'/reader/index.html'})",
      }
const root = await mkdtemp(join(tmpdir(), 'swift-vite-'))
const install = async (name) => {
  const target = join(root, 'node_modules', name)
  const source = join(modules, name)
  await access(join(source, 'package.json'))
  await mkdir(dirname(target), { recursive: true })
  await symlink(source, target, 'dir')
}
const put = async (path, content) => {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}
const html =
  '<!doctype html><html lang="en"><head><link rel="icon" href="data:,"><meta charset="utf-8"><title>Reader</title></head><body><main></main><script type="module" src="/src/main.js"></script></body></html>'
const app = `import React from 'react'
import {createRoot} from 'react-dom/client'
createRoot(document.querySelector('main')).render(React.createElement('h1',null,location.pathname + location.search + location.hash))`
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
}

async function verify(browser, folder, scope, worker) {
  const nested = scope !== '/'
  const entry = join(root, folder)
  let generation = 1
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    try {
      if (process.env.WEB_PROJECT_DEBUG) console.error('GET', pathname)
      assert(pathname.startsWith(scope))
      const file = pathname.slice(scope.length) || 'index.html'
      assert(/^[a-zA-Z0-9._/-]+$/.test(file) && !file.split('/').includes('..'))
      const bytes =
        file === 'dynamic.svg'
          ? '<svg xmlns="http://www.w3.org/2000/svg"><title>live</title></svg>'
          : await readFile(join(entry, file))
      res.writeHead(200, {
        'content-type': mime[extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
      })
      res.end(file === worker ? bytes.toString() + '\n// revision ' + generation : bytes)
    } catch {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + scope
  const close = async () => {
    if (!server.listening) return
    const finished = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await finished
  }
  const context = await browser.newContext({ serviceWorkers: 'allow' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => {
    errors.push(String(error))
    console.error(error)
  })
  context.on('console', (message) => {
    if (message.text().includes('SW registration failed')) errors.push(message.text())
  })
  try {
    page.setDefaultTimeout(20000)
    const online = await page.goto(base)
    assert.equal(online.status(), 200)
    assert.equal(await page.locator('h1').innerText(), scope)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    const registration = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready
      const keys = await caches.keys()
      const paths = (
        await Promise.all(
          keys.map(async (key) =>
            (await (await caches.open(key)).keys()).map((request) => new URL(request.url).pathname),
          ),
        )
      ).flat()
      return { scope: reg.scope, script: reg.active.scriptURL, paths }
    })
    assert.equal(registration.scope, base)
    assert.equal(registration.script, base + worker)
    assert(registration.paths.includes(scope + 'index.html'))
    assert(
      registration.paths.some((path) => path.startsWith(scope + 'assets/') && path.endsWith('.js')),
    )
    if (nested) {
      await page.evaluate(async () => {
        const image = await fetch('./dynamic.svg')
        if (!image.ok || !(await image.text()).includes('live')) throw Error('Image fetch failed')
      })
      await page.waitForFunction(async () =>
        Boolean(await (await caches.open('images')).match('./dynamic.svg')),
      )
      generation++
      await page.evaluate(async () => {
        await (await navigator.serviceWorker.ready).update()
      })
      // Capture the waiting worker and post in the same browser turn.
      // Reading registration.waiting in a later evaluate can race state updates.
      await page.waitForFunction(async () => {
        if (document.body.dataset.sent) return document.body.dataset.activated === 'yes'
        const registration = await navigator.serviceWorker.getRegistration()
        const waiting = registration?.waiting
        if (!waiting || waiting.state !== 'installed') return false
        document.body.dataset.sent = 'yes'
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            if (navigator.serviceWorker.controller === waiting) {
              document.body.dataset.activated = 'yes'
            }
          },
          { once: true },
        )
        waiting.postMessage({ type: 'SKIP_WAITING' })
        return false
      })
    } else {
      assert(registration.paths.includes('/offline/demo.wasm'))
      assert(
        registration.paths.some(
          (path) => path.startsWith('/assets/workbox-window') && path.endsWith('.js'),
        ),
      )
      assert(!registration.paths.includes('/offline/unused.bin'))
    }
    // Stop the origin itself. Browser offline emulation alone can leave a
    // service worker with a functioning network connection.
    await close()
    await context.setOffline(true)
    const cold = await context.newPage()
    cold.setDefaultTimeout(20000)
    cold.on('pageerror', (error) => errors.push(String(error)))
    const suffix = 'books/' + randomUUID() + '?page=2#notes'
    const response = await cold.goto(base + suffix)
    assert.equal(response.status(), 200)
    assert.equal(response.fromServiceWorker(), true)
    assert.equal(await cold.locator('h1').innerText(), scope + suffix)
    const offline = await cold.evaluate(
      async ({ base, nested }) => {
        const read = async (path) => {
          try {
            const r = await fetch(base + path)
            return r.ok ? await r.text() : null
          } catch {
            return null
          }
        }
        return {
          online: navigator.onLine,
          miss: await read('api/not-in-cache.json'),
          image: nested ? await read('dynamic.svg') : null,
        }
      },
      { base, nested },
    )
    assert.equal(offline.online, false)
    assert.equal(offline.miss, null)
    if (nested) assert.match(offline.image, /<title>live<\/title>/)
    else {
      const wasm = await cold.evaluate(async () =>
        WebAssembly.validate(await (await fetch('/offline/demo.wasm')).arrayBuffer()),
      )
      assert.equal(wasm, true)
    }
    const missing = await context.newPage()
    await assert.rejects(
      missing.goto(base + (nested ? 'missing.json' : 'api/uncached'), { timeout: 10000 }),
      /net::ERR_/,
    )
    assert.deepEqual(errors, [])
    return {
      scope,
      worker,
      offlinePath: scope + suffix,
      fromWorker: response.fromServiceWorker(),
      cached: registration.paths.sort(),
      networkMiss: offline.miss === null,
      imageCached: offline.image !== null,
      activatedRevision: generation,
    }
  } finally {
    await close()
    await context.close()
  }
}

try {
  process.chdir(root)
  for (const name of [
    'vite',
    'workbox-build',
    'playwright',
    '@molecule/app-vite-config-default',
    '@molecule/app-service-worker-default',
    '@molecule/app-pwa-default',
    'vite-plugin-pwa',
    'workbox-window',
    'react',
    'react-dom',
    '@vitejs/plugin-react',
    '@tailwindcss/vite',
  ])
    await install(name)
  await put(
    'package.json',
    JSON.stringify({
      name: 'swift-offline-project',
      private: true,
      type: 'module',
      dependencies: { '@molecule/app-pwa-default': '*' },
    }),
  )
  await put(
    'tools.mjs',
    "export {build, version} from 'vite';export {chromium} from 'playwright';export {injectManifest} from 'workbox-build'",
  )
  const { build, version, chromium, injectManifest } = await import(
    pathToFileURL(join(root, 'tools.mjs'))
  )
  await put('index.html', html)
  await put('src/main.js', app)
  await put('public/offline/demo.wasm', Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))
  await put('public/offline/unused.bin', 'excluded')
  await put('vite.config.mjs', input.vite)
  const options = { root, mode: 'production', logLevel: 'error', cacheDir: join(root, '.cache') }
  await build({ ...options, configFile: join(root, 'vite.config.mjs') })
  const manifest = JSON.parse(await readFile(join(root, 'dist/manifest.webmanifest'), 'utf8'))
  assert.equal(manifest.name, input.name)
  assert.equal(manifest.display, 'standalone')
  assert(manifest.icons.some((icon) => icon.purpose === 'maskable'))
  for (const asset of ['sw.js', 'push-sw.js', 'release-notes.json'])
    await access(join(root, 'dist', asset))

  // A second isolated app uses the Swift-generated worker, not Vite's
  // generated sw.js. Install it below the root to exercise the shell path.
  await put('src/main.js', app + "\nnavigator.serviceWorker.register('/reader/service-worker.js')")
  await build({
    ...options,
    configFile: false,
    base: '/reader/',
    publicDir: false,
    build: { outDir: 'reader' },
  })
  await put('worker-entry.js', input.worker)
  await build({
    ...options,
    configFile: false,
    publicDir: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      outDir: 'worker',
      lib: {
        entry: join(root, 'worker-entry.js'),
        formats: ['iife'],
        name: 'OfflineReader',
        fileName: () => 'worker.js',
      },
    },
  })
  const injected = await injectManifest({
    globDirectory: join(root, 'reader'),
    globPatterns: ['index.html', 'assets/**/*.{js,css}'],
    swSrc: join(root, 'worker/worker.js'),
    swDest: join(root, 'reader/service-worker.js'),
  })
  assert.deepEqual(injected.warnings, [])
  assert(injected.count >= 2)
  const browser = await chromium.launch({ executablePath: env.MOLECULE_CHROMIUM || undefined })
  try {
    const generated = await verify(browser, 'dist', '/', 'sw.js')
    const custom = await verify(browser, 'reader', '/reader/', 'service-worker.js')
    console.log(
      JSON.stringify({
        name: manifest.name,
        vite: version,
        chromium: browser.version(),
        generated,
        custom,
      }),
    )
  } finally {
    await browser.close()
  }
} finally {
  process.chdir(cwd)
  await rm(root, { force: true, recursive: true })
}
