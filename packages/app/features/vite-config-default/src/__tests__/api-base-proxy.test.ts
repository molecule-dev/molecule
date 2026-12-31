/**
 * Canonical API-base and Vite dev/preview proxy contract tests:
 * covers default port, custom port, origin-only local configuration, explicit `/api`,
 * custom prefixes, external origins, trailing slashes, and cookie-authenticated writes
 * (including a live Vite dev-server proxy check preserving Host and Cookie headers).
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import { createServer as createViteServer } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@vitejs/plugin-react', () => ({ default: () => ({ name: 'react' }) }))
vi.mock('@tailwindcss/vite', () => ({ default: () => ({ name: 'tailwindcss' }) }))
vi.mock('vite-plugin-pwa', () => ({
  VitePWA: (options: unknown) => [{ name: 'vite-plugin-pwa', __options: options }],
}))

import {
  createFrameworkViteConfig,
  resolveApiBaseUrl,
  resolveViteApiConfig,
} from '../framework-config.js'

const branding = { APP_NAME: 'Catalog', APP_DESCRIPTION: 'Catalog app', BRAND_COLOR: '#224466' }

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('resolveApiBaseUrl and resolveViteApiConfig', () => {
  it('defaults to /api and http://localhost:4000 when no env vars are set', () => {
    expect(resolveApiBaseUrl(undefined)).toBe('/api')
    expect(resolveApiBaseUrl('')).toBe('/api')
    expect(resolveApiBaseUrl('   ')).toBe('/api')
    expect(resolveViteApiConfig({})).toEqual({
      apiBaseUrl: '/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4000',
      isLocalTarget: true,
    })
  })

  it('uses PORT for local proxy target when VITE_API_URL and VITE_API_PROXY_TARGET are unset', () => {
    expect(resolveViteApiConfig({ PORT: '4100' })).toEqual({
      apiBaseUrl: '/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4100',
      isLocalTarget: true,
    })
  })

  it('prioritizes VITE_API_PROXY_TARGET origin while keeping browser API base same-origin', () => {
    expect(
      resolveViteApiConfig({
        VITE_API_PROXY_TARGET: 'http://localhost:4010/api/',
        PORT: '4000',
      }),
    ).toEqual({
      apiBaseUrl: '/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4010',
      isLocalTarget: true,
    })

    expect(
      resolveViteApiConfig({
        VITE_API_PROXY_TARGET: 'https://staging.example.test/api/',
        VITE_API_URL: '/v2/',
      }),
    ).toEqual({
      apiBaseUrl: '/v2',
      apiPrefix: '/v2',
      proxyTarget: 'https://staging.example.test',
      isLocalTarget: false,
    })
  })

  it('handles origin-only local VITE_API_URL by proxying to that origin and keeping browser base on /api', () => {
    for (const raw of [
      'http://localhost:4010',
      'http://localhost:4010/',
      'http://127.0.0.1:4010',
      'http://[::1]:4010/',
    ]) {
      const expectedOrigin = new URL(raw).origin
      expect(resolveApiBaseUrl(raw)).toBe('/api')
      expect(resolveViteApiConfig({ VITE_API_URL: raw })).toEqual({
        apiBaseUrl: '/api',
        apiPrefix: '/api',
        proxyTarget: expectedOrigin,
        isLocalTarget: true,
      })
    }
  })

  it('handles explicit /api on relative, local, and external URLs including trailing slashes', () => {
    expect(resolveViteApiConfig({ VITE_API_URL: '/api', PORT: '4050' })).toEqual({
      apiBaseUrl: '/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4050',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: '/api/', PORT: '4050' })).toEqual({
      apiBaseUrl: '/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4050',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: 'http://localhost:4010/api' })).toEqual({
      apiBaseUrl: 'http://localhost:4010/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4010',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: 'http://localhost:4010/api/' })).toEqual({
      apiBaseUrl: 'http://localhost:4010/api',
      apiPrefix: '/api',
      proxyTarget: 'http://localhost:4010',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: 'https://api.example.test/api/' })).toEqual({
      apiBaseUrl: 'https://api.example.test/api',
      apiPrefix: '/api',
      proxyTarget: 'https://api.example.test',
      isLocalTarget: false,
    })
  })

  it('derives custom API prefixes separately from proxy origin and strips trailing slashes', () => {
    expect(resolveViteApiConfig({ VITE_API_URL: '/v1/', PORT: '4200' })).toEqual({
      apiBaseUrl: '/v1',
      apiPrefix: '/v1',
      proxyTarget: 'http://localhost:4200',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: 'http://localhost:4200/custom/api/' })).toEqual({
      apiBaseUrl: 'http://localhost:4200/custom/api',
      apiPrefix: '/custom/api',
      proxyTarget: 'http://localhost:4200',
      isLocalTarget: true,
    })
    expect(resolveViteApiConfig({ VITE_API_URL: 'https://api.example.test/v2/' })).toEqual({
      apiBaseUrl: 'https://api.example.test/v2',
      apiPrefix: '/v2',
      proxyTarget: 'https://api.example.test',
      isLocalTarget: false,
    })
  })

  it('preserves external origin-only URLs for cross-origin and mobile builds without trailing slash', () => {
    expect(resolveApiBaseUrl('https://api.example.test')).toBe('https://api.example.test')
    expect(resolveApiBaseUrl('https://api.example.test/')).toBe('https://api.example.test')
    expect(resolveViteApiConfig({ VITE_API_URL: 'https://api.example.test/' })).toEqual({
      apiBaseUrl: 'https://api.example.test',
      apiPrefix: '/api',
      proxyTarget: 'https://api.example.test',
      isLocalTarget: false,
    })
  })
})

describe('createFrameworkViteConfig API proxy and cookie-authenticated writes', () => {
  it('proxies custom prefixes alongside /api, /health, and /socket.io and excludes them from PWA fallback', () => {
    vi.stubEnv('VITE_API_URL', '/v2/')
    vi.stubEnv('VITE_API_PROXY_TARGET', 'http://localhost:4321/api/')
    const config = createFrameworkViteConfig(branding, { plugins: [] })
    const proxy = config.server?.proxy as Record<
      string,
      { target: string; changeOrigin?: boolean; ws?: boolean }
    >

    expect(Object.keys(proxy)).toEqual(['/v2', '/api', '/health', '/socket.io'])
    expect(proxy['/v2']).toEqual({ target: 'http://localhost:4321', changeOrigin: false })
    expect(proxy['/api']).toEqual({ target: 'http://localhost:4321', changeOrigin: false })
    expect(proxy['/health']).toEqual({ target: 'http://localhost:4321', changeOrigin: false })
    expect(proxy['/socket.io']).toEqual({
      target: 'http://localhost:4321',
      changeOrigin: true,
      ws: true,
    })
    expect(config.preview?.proxy).toBe(proxy)

    const pwa = (config.plugins ?? [])
      .flat(Infinity as 1)
      .find((p) => (p as { name?: string } | null)?.name === 'vite-plugin-pwa') as unknown as {
      __options: { workbox: { navigateFallbackDenylist: RegExp[] } }
    }
    const denylist = pwa.__options.workbox.navigateFallbackDenylist
    expect(denylist.some((re) => re.test('/v2/items'))).toBe(true)
    expect(denylist.some((re) => re.test('/api/items'))).toBe(true)
    expect(denylist.some((re) => re.test('/dashboard'))).toBe(false)
  })

  it('sets changeOrigin false for local targets and true for external targets', () => {
    vi.stubEnv('VITE_API_URL', 'http://localhost:4010')
    vi.stubEnv('VITE_API_PROXY_TARGET', '')
    const localCfg = createFrameworkViteConfig(branding, { plugins: [] })
    const localProxy = localCfg.server?.proxy as Record<
      string,
      { target: string; changeOrigin?: boolean }
    >
    expect(localProxy['/api']).toEqual({ target: 'http://localhost:4010', changeOrigin: false })
    expect(localProxy['/health']).toEqual({ target: 'http://localhost:4010', changeOrigin: false })

    vi.stubEnv('VITE_API_URL', 'https://api.example.test/api/')
    const externalCfg = createFrameworkViteConfig(branding, { plugins: [] })
    const externalProxy = externalCfg.server?.proxy as Record<
      string,
      { target: string; changeOrigin?: boolean }
    >
    expect(externalProxy['/api']).toEqual({
      target: 'https://api.example.test',
      changeOrigin: true,
    })
    expect(externalProxy['/health']).toEqual({
      target: 'https://api.example.test',
      changeOrigin: true,
    })
  })

  it('preserves browser Host and Cookie headers on cookie-authenticated writes through the live Vite proxy', async () => {
    const apiServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const origin = req.headers.origin
      const host = req.headers.host
      const cookie = req.headers.cookie ?? ''
      if (req.method === 'POST' && req.url === '/api/items') {
        const originHost = origin ? new URL(origin).host : ''
        if (!cookie.includes('session=valid')) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'missing-cookie' }))
          return
        }
        if (originHost !== host) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'csrf-host-mismatch', originHost, host }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, host, cookie }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
    const apiPort = (apiServer.address() as AddressInfo).port

    vi.stubEnv('VITE_API_URL', `http://127.0.0.1:${apiPort}`)
    vi.stubEnv('VITE_API_PROXY_TARGET', '')
    vi.stubEnv('VITE_PORT', '0')
    vi.stubEnv('VITE_OPEN', 'false')

    const baseConfig = createFrameworkViteConfig(branding, {
      plugins: [],
      pwa: false,
      registerPwa: false,
      pushHandler: false,
      releaseNotes: false,
    })
    const viteServer = await createViteServer({
      ...baseConfig,
      configFile: false,
      logLevel: 'silent',
      server: {
        ...baseConfig.server,
        host: '127.0.0.1',
        port: 0,
        open: false,
      },
    })

    try {
      await viteServer.listen()
      const vitePort = (viteServer.httpServer?.address() as AddressInfo).port
      // Local origin-only VITE_API_URL normalizes to same-origin /api inside Vite's resolved env.
      expect(viteServer.config.env.VITE_API_URL).toBe('/api')

      const origin = `http://127.0.0.1:${vitePort}`
      const response = await fetch(`${origin}/api/items`, {
        method: 'POST',
        headers: {
          origin,
          cookie: 'session=valid',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Notebook' }),
      })
      expect(response.status).toBe(200)
      const payload = (await response.json()) as { ok: boolean; host: string; cookie: string }
      expect(payload).toEqual({
        ok: true,
        host: `127.0.0.1:${vitePort}`,
        cookie: 'session=valid',
      })
    } finally {
      await viteServer.close()
      await new Promise<void>((resolve) => apiServer.close(() => resolve()))
    }
  })
})
