/// <reference types="vitest/config" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const vite = vi.hoisted(() => ({ major: 8 }))
vi.mock('vite', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  get version() {
    return `${vite.major}.0.0`
  },
}))

vi.mock('@tailwindcss/vite', () => ({ default: () => ({ name: 'tailwindcss' }) }))
vi.mock('@vitejs/plugin-react', () => ({ default: () => ({ name: 'react' }) }))
vi.mock('vite-plugin-pwa', () => ({
  // Capture the options so tests can assert on the workbox config the real
  // plugin would receive.
  VitePWA: (options: unknown) => ({ name: 'pwa', __options: options }),
}))

import { createDefaultViteConfig, PUSH_SW_FILENAME } from '../index.js'

describe('@molecule/app-vite-config-default', () => {
  it.each([5, 7, 8])('keeps production output compatible with Vite %s', (major) => {
    vite.major = major
    try {
      const config = createDefaultViteConfig({
        APP_NAME: 'Library',
        APP_DESCRIPTION: 'Books',
        BRAND_COLOR: '#123456',
      })
      expect(config.build).toBeDefined()
      if (major < 8) expect(config.build!.rolldownOptions).toBeUndefined()
      else
        expect(config.build?.rolldownOptions?.output).toMatchObject({ strictExecutionOrder: true })
    } finally {
      vite.major = 8
    }
  })

  it('exports createDefaultViteConfig factory', () => {
    expect(typeof createDefaultViteConfig).toBe('function')
  })

  it('returns a UserConfig with plugins, resolve, optimizeDeps, server, build, envPrefix', () => {
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    expect(cfg.plugins).toBeDefined()
    expect(cfg.resolve?.dedupe).toContain('react')
    expect(cfg.resolve?.dedupe).toContain('react-router-dom')
    // Run from this package, where React is installed: both are pinned.
    expect(Object.keys((cfg.resolve?.alias ?? {}) as Record<string, string>)).toEqual([
      'react',
      'react-dom',
    ])
    // Every forced include is installed here (none Vite cannot resolve).
    expect(cfg.optimizeDeps?.include).toContain('react')
    expect(cfg.optimizeDeps?.include).not.toContain('void-elements')
    expect(cfg.optimizeDeps).toBeDefined()
    expect(cfg.server?.proxy).toHaveProperty('/api')
    expect(cfg.server?.proxy).toHaveProperty('/health')
    expect(cfg.server?.proxy).toHaveProperty('/socket.io')
    // `vite preview` serves the production bundle with the same routes (X1 flash-m42).
    expect(cfg.preview?.proxy).toBe(cfg.server!.proxy)
    expect(cfg.build?.outDir).toBe('dist')
    expect(cfg.envPrefix).toBe('VITE_')
  })

  it('proxies /socket.io with websocket upgrade to the same API target as /api', () => {
    // Realtime (@molecule/api-realtime-socketio) attaches its socket.io
    // server to the API's HTTP server, so the dev proxy must forward the
    // websocket upgrade to the same target /api uses — without ws: true,
    // same-origin realtime connections fail in dev.
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    const proxy = cfg.server?.proxy as Record<
      string,
      { target?: unknown; ws?: boolean; changeOrigin?: boolean }
    >
    expect(proxy['/socket.io']).toMatchObject({ ws: true, changeOrigin: true })
    expect(proxy['/socket.io'].target).toBe(proxy['/api'].target)
    expect(proxy['/api']).toMatchObject({ changeOrigin: false })
    expect(proxy['/health']).toMatchObject({ changeOrigin: false })
  })

  it('enables changeOrigin on /api and /health when VITE_API_URL points to a remote host', () => {
    const prev = process.env.VITE_API_URL
    try {
      process.env.VITE_API_URL = 'https://staging.example.com/api'
      const cfg = createDefaultViteConfig({
        APP_NAME: 'TestApp',
        APP_DESCRIPTION: 'A test app',
        BRAND_COLOR: '#ff0000',
      })
      const proxy = cfg.server?.proxy as Record<
        string,
        { target?: unknown; changeOrigin?: boolean }
      >
      expect(proxy['/api']).toMatchObject({
        target: 'https://staging.example.com',
        changeOrigin: true,
      })
      expect(proxy['/health']).toMatchObject({
        target: 'https://staging.example.com',
        changeOrigin: true,
      })
    } finally {
      if (prev === undefined) delete process.env.VITE_API_URL
      else process.env.VITE_API_URL = prev
    }
  })

  it('origin-isolates the dev server so a stuck/looping build cannot freeze the IDE that previews it', () => {
    // Every scaffolded app shares this origin's "site" (localhost/127.0.0.1) with
    // the IDE that frames it as a cross-origin iframe. Without Origin-Agent-Cluster,
    // the renderer can reuse a single process for both, so a hung/looping app build
    // can take the host IDE down with it. Regression guard: this header was present
    // in an unused legacy template but missing here — the generator every scaffolded
    // app actually uses — so no real app ever got the isolation.
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    expect(cfg.server?.headers).toMatchObject({ 'Origin-Agent-Cluster': '?1' })
  })

  it('ships the push service-worker extension: importScripts + emit plugin', () => {
    // The Workbox generateSW output has NO 'push' listener of its own — a
    // delivered web-push displayed nothing until the shared push handler was
    // importScripts-ed into it. Regression guard on both halves of the wiring.
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    const plugins = (cfg.plugins ?? []) as Array<{ name?: string; __options?: unknown }>
    const pwa = plugins.find((p) => p?.name === 'pwa')
    expect(pwa, 'VitePWA plugin present').toBeDefined()
    expect(pwa?.__options).toMatchObject({ injectRegister: false, registerType: 'prompt' })
    const workbox = (pwa?.__options as { workbox?: { importScripts?: string[] } })?.workbox
    expect(workbox?.importScripts).toContain(PUSH_SW_FILENAME)
    expect(
      plugins.some((p) => p?.name === 'molecule:push-sw'),
      'push-sw emit plugin present',
    ).toBe(true)
  })

  it('precaches the app shell, not every route and locale chunk', () => {
    // Precaching every emitted JS shipped the whole app (249 entries, 2.2 MB
    // in a fresh scaffold) to every visitor on first load, before the worker
    // could even take control. Only the entry JS/CSS, the HTML, the icons and
    // the fonts belong in the precache; page and locale chunks are fetched on
    // demand and cached by the HTTP cache.
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    const plugins = (cfg.plugins ?? []) as Array<{ name?: string; __options?: unknown }>
    const pwa = plugins.find((p) => p?.name === 'pwa')
    type Entry = { url: string; revision: string | null }
    const workbox = (
      pwa?.__options as {
        workbox?: {
          globPatterns?: string[]
          manifestTransforms?: Array<(entries: Entry[]) => { manifest: Entry[] }>
        }
      }
    )?.workbox
    expect(workbox?.globPatterns).toEqual(['**/*.{html,ico,png,svg}', 'assets/**/*.{js,css}'])
    // The old catch-all must not come back.
    expect(workbox?.globPatterns).not.toContain('**/*.{js,css,html,ico,png,svg,woff,woff2}')
    // Of the bundle's scripts and styles, only those the first page load runs stay
    // (recorded during the build; none here, so a route chunk is dropped).
    const entries = [
      { url: 'index.html', revision: '1' },
      { url: 'icons/icon-192.svg', revision: '2' },
      { url: 'assets/settings-page-abc123.js', revision: null },
    ]
    expect(workbox?.manifestTransforms?.[0](entries).manifest.map((entry) => entry.url)).toEqual([
      'index.html',
      'icons/icon-192.svg',
    ])
  })

  it('keeps the Playwright e2e/ suite out of vitest collection', () => {
    // `mlcl create` copies a template's Playwright specs to app/e2e, where
    // vitest's default include (`**/*.{test,spec}.?(c|m)[jt]s?(x)`) collects
    // them and every one fails with "Playwright Test did not expect
    // test.describe() to be called here" before the user has written a line.
    // `exclude` REPLACES vitest's defaults, so those must survive next to
    // the e2e entry or node_modules would be collected instead.
    const cfg = createDefaultViteConfig({
      APP_NAME: 'TestApp',
      APP_DESCRIPTION: 'A test app',
      BRAND_COLOR: '#ff0000',
    })
    expect(cfg.test?.exclude).toEqual(
      expect.arrayContaining(['**/e2e/**', '**/node_modules/**', '**/.git/**']),
    )
  })

  describe('dev-server host exposure: standalone vs molecule sandbox', () => {
    const originalEnv = { ...process.env }
    const BRANDING = { APP_NAME: 'TestApp', APP_DESCRIPTION: 'A test app', BRAND_COLOR: '#ff0000' }

    beforeEach(() => {
      delete process.env.VITE_HOST
      delete process.env.VITE_ALLOWED_HOSTS
    })

    afterEach(() => {
      process.env = { ...originalEnv }
    })

    it('standalone (default): binds localhost, Host allowlist, strict fs — no LAN exposure, no DNS-rebind, no /@fs/ reads', () => {
      // No /etc/mol marker and no VITE_HOST on a dev machine (this test
      // environment is itself standalone).
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.host).toBe('localhost')
      expect(cfg.server?.allowedHosts).toEqual(['localhost', '.localhost'])
      // fs key absent → Vite's strict default confines /@fs/ to the project.
      expect(cfg.server!.fs).toBeUndefined()
    })

    it('standalone: VITE_ALLOWED_HOSTS extends the Host allowlist', () => {
      process.env.VITE_ALLOWED_HOSTS = 'myapp.test, dev.lan'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.allowedHosts).toEqual(['localhost', '.localhost', 'myapp.test', 'dev.lan'])
      expect(cfg.server?.host).toBe('localhost')
    })

    it('standalone: VITE_ALLOWED_HOSTS=* disables Host checking (explicit opt-in)', () => {
      process.env.VITE_ALLOWED_HOSTS = '*'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.allowedHosts).toBe(true)
    })

    it('sandbox: VITE_HOST selects the wide-open sandbox posture (0.0.0.0, any Host, fs.strict off)', () => {
      process.env.VITE_HOST = '0.0.0.0'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.host).toBe('0.0.0.0')
      expect(cfg.server?.allowedHosts).toBe(true)
      expect(cfg.server?.fs).toEqual({ strict: false })
    })

    it('sandbox: VITE_HOST pins a specific address while keeping allowedHosts/fs posture', () => {
      process.env.VITE_HOST = '127.0.0.1'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.host).toBe('127.0.0.1')
      expect(cfg.server?.allowedHosts).toBe(true)
      expect(cfg.server?.fs).toEqual({ strict: false })
    })
  })

  describe('dev-server watcher: sandbox polls, a dev machine keeps inotify', () => {
    const originalEnv = { ...process.env }
    const BRANDING = { APP_NAME: 'TestApp', APP_DESCRIPTION: 'A test app', BRAND_COLOR: '#ff0000' }

    beforeEach(() => {
      delete process.env.VITE_HOST
      delete process.env.VITE_WATCH_POLLING
    })

    afterEach(() => {
      process.env = { ...originalEnv }
    })

    // A replaced directory kills an inotify watch silently and permanently (chokidar never
    // re-arms), so the dev server serves pre-edit modules forever — X1 flash-m79 lost 3.5
    // minutes and a run to it. A polling watcher has no inode to lose.
    it('standalone (default): leaves Vite’s inotify watcher alone', () => {
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server).toBeDefined()
      expect(cfg.server!.watch).toBeUndefined()
    })

    it('sandbox: polls the app tree instead of watching inodes', () => {
      process.env.VITE_HOST = '0.0.0.0'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server?.watch?.usePolling).toBe(true)
      // Bounded: the tree walked is the app's own source, so this stays cheap.
      expect(cfg.server?.watch?.interval).toBeLessThanOrEqual(1000)
    })

    it('VITE_WATCH_POLLING overrides the detection both ways', () => {
      process.env.VITE_WATCH_POLLING = '1'
      expect(createDefaultViteConfig(BRANDING).server?.watch?.usePolling).toBe(true)
      process.env.VITE_WATCH_POLLING = '0'
      const cfg = createDefaultViteConfig(BRANDING)
      expect(cfg.server).toBeDefined()
      expect(cfg.server!.watch).toBeUndefined()
    })
  })

  describe('dev-server auto-open: headless-safe defaults with explicit overrides', () => {
    const originalEnv = { ...process.env }
    const BRANDING = { APP_NAME: 'TestApp', APP_DESCRIPTION: 'A test app', BRAND_COLOR: '#ff0000' }

    beforeEach(() => {
      delete process.env.VITE_OPEN
      delete process.env.BROWSER
      delete process.env.CI
      delete process.env.VITE_HOST
      delete process.env.DISPLAY
      delete process.env.WAYLAND_DISPLAY
    })

    afterEach(() => {
      process.env = { ...originalEnv }
    })

    it('disables auto-open in CI, in a sandbox, or on headless Linux without DISPLAY/WAYLAND_DISPLAY', () => {
      process.env.CI = 'true'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(false)

      delete process.env.CI
      process.env.VITE_HOST = '0.0.0.0'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(false)

      delete process.env.VITE_HOST
      if (process.platform === 'linux') {
        expect(createDefaultViteConfig(BRANDING).server?.open).toBe(false)
      }
    })

    it('enables auto-open on a desktop session with DISPLAY unless VITE_OPEN=false or BROWSER=none', () => {
      process.env.DISPLAY = ':0'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(true)

      process.env.VITE_OPEN = 'false'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(false)

      delete process.env.VITE_OPEN
      process.env.BROWSER = 'none'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(false)
    })

    it('allows explicit VITE_OPEN=true to override headless defaults', () => {
      process.env.CI = 'true'
      process.env.VITE_OPEN = 'true'
      expect(createDefaultViteConfig(BRANDING).server?.open).toBe(true)
    })
  })
})
