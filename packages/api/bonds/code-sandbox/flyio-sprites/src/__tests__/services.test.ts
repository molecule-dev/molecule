import { describe, expect, it, vi } from 'vitest'

import { SpritesV2Client } from '../client.js'
import { ensureService, ensureServiceV2 } from '../services.js'
import { fakeSprite } from './helpers.js'

const VITE = {
  name: 'vite',
  cmd: 'npx',
  args: ['vite', '--host', '0.0.0.0', '--port', '5173'],
  dir: '/workspace/my-app/app',
  env: { BROWSER: 'none' },
  httpPort: 5173,
}

describe('ensureService', () => {
  it('creates a missing service with http_port for URL routing', async () => {
    const sprite = fakeSprite()
    await ensureService(sprite, VITE)
    expect(sprite.serviceCreates).toHaveLength(1)
    expect(sprite.serviceCreates[0].config).toMatchObject({
      cmd: 'npx',
      dir: '/workspace/my-app/app',
      httpPort: 5173,
    })
  })

  it('is a no-op when the definition already matches', async () => {
    const sprite = fakeSprite({
      services: { vite: VITE },
    })
    await ensureService(sprite, VITE)
    expect(sprite.serviceCreates).toHaveLength(0)
    expect(sprite.serviceStops).toHaveLength(0)
  })

  it.each([{ httpPort: 5174 }, { env: { BROWSER: 'legacy' } }])(
    'reconciles a changed routing port or environment',
    async (stale) => {
      const sprite = fakeSprite({ services: { vite: { ...VITE, ...stale } } })
      await ensureService(sprite, VITE)
      expect(sprite.serviceStops).toEqual(['vite'])
      expect(await sprite.getService('vite')).toMatchObject({
        env: VITE.env,
        httpPort: VITE.httpPort,
      })
    },
  )

  it('stops + deletes + recreates when the definition differs (the running-PUT trap)', async () => {
    const sprite = fakeSprite({
      services: { vite: { cmd: VITE.cmd, args: VITE.args, dir: '/workspace/OLD/app' } },
    })
    await ensureService(sprite, VITE)
    expect(sprite.serviceStops).toEqual(['vite'])
    expect(sprite.serviceDeletes).toEqual(['vite'])
    expect(sprite.serviceCreates).toHaveLength(1)
  })

  it('THROWS when the definition did not take (silently-kept old command)', async () => {
    const sprite = fakeSprite({
      services: { vite: { cmd: VITE.cmd, args: VITE.args, dir: '/workspace/OLD/app' } },
      applyServiceCreates: false,
    })
    // Recreate the stale definition after delete so the read-back sees it.
    const originalDelete = sprite.deleteService.bind(sprite)
    sprite.deleteService = async (name: string) => {
      await originalDelete(name)
    }
    await expect(ensureService(sprite, VITE)).rejects.toThrow(/did not take/)
  })

  it('tolerates a failing stop (service not running) and still recreates', async () => {
    const sprite = fakeSprite({
      services: { vite: { cmd: 'old', args: [], dir: undefined } },
    })
    sprite.stopService = async () => {
      throw new Error('service not running')
    }
    await ensureService(sprite, VITE)
    expect(sprite.serviceCreates).toHaveLength(1)
  })

  it('uses the legacy SpriteLike path even when the handle carries a non-V2 .client property', async () => {
    const sprite = Object.assign(
      fakeSprite({
        services: { vite: { ...VITE, httpPort: 5174 } },
      }),
      { client: { baseURL: 'http://127.0.0.1:8080' } },
    )
    await ensureService(sprite, VITE)
    expect(sprite.serviceStops).toEqual(['vite'])
    expect(sprite.serviceDeletes).toEqual(['vite'])
    expect(sprite.serviceCreates).toHaveLength(1)
    expect(await sprite.getService('vite')).toMatchObject({ httpPort: 5173 })
  })
})

describe('ensureServiceV2', () => {
  it('upserts a Sprites 2 service and enables public URL auth for non-http HTTP services', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    let stored: Record<string, unknown> | null = null
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      const method = init?.method ?? 'GET'
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined
      calls.push({ method, path: url.pathname, body })

      if (method === 'GET' && url.pathname === '/v1/sprites/s1/services/vite') {
        if (!stored) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        return new Response(
          JSON.stringify({
            data: { ...stored, public_url: 'https://vite--s1--default--org.sprites.app' },
          }),
          { status: 200 },
        )
      }
      if (method === 'PUT' && url.pathname === '/v1/sprites/s1/services/vite') {
        stored = body ?? null
        return new Response(JSON.stringify({ type: 'service', name: 's1' }), { status: 200 })
      }
      if (method === 'PUT' && url.pathname === '/v1/sprites/s1') {
        return new Response(JSON.stringify({ name: 's1', status: 'running' }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const record = await ensureServiceV2(client, 's1', { ...VITE, publicUrl: true })
    expect(record.public_url).toBe('https://vite--s1--default--org.sprites.app')
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/sprites/s1/services/vite',
      'PUT /v1/sprites/s1/services/vite',
      'PUT /v1/sprites/s1',
      'GET /v1/sprites/s1/services/vite',
    ])
    expect(calls[2].body).toEqual({ url_settings: { services: { vite: { auth: 'public' } } } })

    // Re-running via dual-target ensureService is a no-op PUT-wise when definition matches.
    await ensureService({ client, name: 's1' }, VITE)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2)
  })

  it('throws when the verified Sprites 2 service definition still mismatches', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.pathname === '/v1/sprites/s1/services/vite') {
        return new Response(
          JSON.stringify({
            data: { process: { argv: ['wrong'], cwd: '/old' }, endpoint: { port: 9999 } },
          }),
          { status: 200 },
        )
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ name: 's1' }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    await expect(ensureServiceV2(client, 's1', VITE)).rejects.toThrow(/did not take/)
  })
})
