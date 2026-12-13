import type { IncomingMessage, ServerResponse } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { createTestApp, type TestApp } from '../http/index.js'

describe('createTestApp (@molecule/api-testing/http)', () => {
  const apps: TestApp[] = []

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close()
    }
  })

  it('serves requests over ephemeral loopback HTTP, serializes JSON, and tracks cookies', async () => {
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/login') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { user: string }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Set-Cookie', `sid=${parsed.user}; HttpOnly; Path=/`)
          res.end(JSON.stringify({ ok: true, user: parsed.user }))
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/me') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            cookie: req.headers.cookie ?? null,
            filter: url.searchParams.get('filter'),
            header: req.headers['x-test'] ?? null,
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/logout') {
        res.statusCode = 204
        res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/')
        res.end()
        return
      }
      res.statusCode = 404
      res.end('not found')
    }

    const app = await createTestApp(handler, { headers: { 'x-test': 'default' } })
    apps.push(app)

    expect(app.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const login = await app.post<{ ok: boolean; user: string }>('/login', { user: 'alice' })
    expect(login.status).toBe(200)
    expect(login.ok).toBe(true)
    expect(login.body).toEqual({ ok: true, user: 'alice' })
    expect(app.getCookies()).toEqual({ sid: 'alice' })

    const me = await app.get<{
      cookie: string | null
      filter: string | null
      header: string | null
    }>('/me', { query: { filter: 'inbox' } })
    expect(me.status).toBe(200)
    expect(me.body).toEqual({ cookie: 'sid=alice', filter: 'inbox', header: 'default' })

    const logout = await app.post('/logout')
    expect(logout.status).toBe(204)
    expect(app.getCookies()).toEqual({})

    const afterLogout = await app.get<{ cookie: string | null }>('/me')
    expect(afterLogout.body.cookie).toBeNull()
  })

  it('supports isolated sibling clients via createClient() against the same server', async () => {
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/login') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { user: string }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Set-Cookie', `sid=${parsed.user}; Path=/`)
          res.end(JSON.stringify({ user: parsed.user }))
        })
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          cookie: req.headers.cookie ?? null,
          role: req.headers['x-role'] ?? null,
        }),
      )
    }

    const app = await createTestApp(handler)
    apps.push(app)

    const alice = app.createClient({ headers: { 'x-role': 'owner' } })
    const bob = app.createClient({ headers: { 'x-role': 'guest' } })

    await alice.post('/login', { user: 'alice' })
    await bob.post('/login', { user: 'bob' })

    const aliceMe = await alice.get<{ cookie: string | null; role: string | null }>('/me')
    const bobMe = await bob.get<{ cookie: string | null; role: string | null }>('/me')
    const rootMe = await app.get<{ cookie: string | null; role: string | null }>('/me')

    expect(aliceMe.body).toEqual({ cookie: 'sid=alice', role: 'owner' })
    expect(bobMe.body).toEqual({ cookie: 'sid=bob', role: 'guest' })
    expect(rootMe.body).toEqual({ cookie: null, role: null })
  })
})
