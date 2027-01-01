import type { IncomingMessage, ServerResponse } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { createTestApp, expectJsonResponse, type TestApp } from '../http/index.js'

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

  it('expectJson() and expectJsonResponse() verify status, non-null JSON bodies, and optional type guards', async () => {
    interface Invoice {
      id: string
      totalCents: number
    }
    const isInvoice = (value: unknown): value is Invoice =>
      typeof value === 'object' &&
      value !== null &&
      typeof (value as { id?: unknown }).id === 'string' &&
      typeof (value as { totalCents?: unknown }).totalCents === 'number'

    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/invoices') {
        res.statusCode = 201
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ id: 'inv-1', totalCents: 4200 }))
        return
      }
      if (url.pathname === '/falsy/zero') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end('0')
        return
      }
      if (url.pathname === '/falsy/false') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end('false')
        return
      }
      if (url.pathname === '/falsy/empty-array') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end('[]')
        return
      }
      if (url.pathname === '/null-json') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end('null')
        return
      }
      if (url.pathname === '/empty-204') {
        res.statusCode = 204
        res.end()
        return
      }
      if (url.pathname === '/plain-text') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/plain')
        res.end('{"id":"inv-1"}')
        return
      }
      if (url.pathname === '/invalid-json') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end('{not valid json')
        return
      }
      if (url.pathname === '/server-error') {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'Database unavailable' }))
        return
      }
      res.statusCode = 400
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: 'Invalid input' }))
    }

    const app = await createTestApp(handler)
    apps.push(app)

    // Positive: exact status + non-null JSON body (both method and standalone helper)
    const createdRes = await app.post<Invoice>('/invoices', { totalCents: 4200 })
    const created = createdRes.expectJson(201)
    expect(created).toEqual({ id: 'inv-1', totalCents: 4200 })
    expect(expectJsonResponse(createdRes, 201)).toEqual({ id: 'inv-1', totalCents: 4200 })
    // Default omitted status requires 2xx
    expect(createdRes.expectJson()).toEqual({ id: 'inv-1', totalCents: 4200 })
    // Bound method works when destructured
    const { expectJson } = createdRes
    expect(expectJson(201, isInvoice)).toEqual({ id: 'inv-1', totalCents: 4200 })
    expect(expectJsonResponse(createdRes, 201, isInvoice)).toEqual({
      id: 'inv-1',
      totalCents: 4200,
    })

    // Valid non-null falsy JSON payloads are accepted
    expect((await app.get<number>('/falsy/zero')).expectJson(200)).toBe(0)
    expect((await app.get<boolean>('/falsy/false')).expectJson(200)).toBe(false)
    expect((await app.get<string[]>('/falsy/empty-array')).expectJson(200)).toEqual([])

    // Negative: explicit expected status mismatch (e.g. 500 when expecting 201)
    const errRes = await app.get<{ error: string }>('/server-error')
    expect(() => errRes.expectJson(201)).toThrow(
      /Expected HTTP 201, received 500.*Database unavailable/,
    )
    // Negative: omitted status rejects non-2xx
    expect(() => errRes.expectJson()).toThrow(/Expected 2xx HTTP status, received 500/)
    // Negative: 400 JSON error body CAN be asserted explicitly with expectedStatus = 400
    const badReq = await app.get<{ error: string }>('/bad')
    expect(badReq.expectJson(400)).toEqual({ error: 'Invalid input' })

    // Negative: JSON null body rejected
    const nullRes = await app.get<Invoice | null>('/null-json')
    expect(() => nullRes.expectJson(200)).toThrow(/received JSON null/)

    // Negative: empty 204 body rejected
    const emptyRes = await app.get('/empty-204')
    expect(() => emptyRes.expectJson(204)).toThrow(/received empty body/)

    // Negative: non-JSON content-type rejected even when text looks like JSON
    const plainRes = await app.get('/plain-text')
    expect(() => plainRes.expectJson(200)).toThrow(/received non-JSON content-type "text\/plain"/)

    // Negative: malformed JSON rejected
    const badJsonRes = await app.get('/invalid-json')
    expect(() => badJsonRes.expectJson(200)).toThrow(/received invalid JSON/)

    // Negative: runtime type guard mismatch rejected
    expect(() => badReq.expectJson(400, isInvoice)).toThrow(/failed type guard validation/)

    // Structural TestResponseLike works with standalone expectJsonResponse
    const synthetic = {
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: '{"id":"inv-2","totalCents":900}',
      body: { id: 'inv-2', totalCents: 900 } as Invoice | undefined,
    }
    expect(expectJsonResponse(synthetic, 200)).toEqual({ id: 'inv-2', totalCents: 900 })
  })
})
