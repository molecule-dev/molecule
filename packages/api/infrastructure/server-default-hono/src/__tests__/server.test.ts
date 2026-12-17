import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setLogger } from '@molecule/api-logger'
import { type Middleware, setBodyParser } from '@molecule/api-middleware-body-parser'
import { setCookieParser } from '@molecule/api-middleware-cookie-parser'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-hono'
import { setCors } from '@molecule/api-middleware-cors'
import type {
  MoleculeRequest,
  MoleculeRequestHandler,
  MoleculeResponse,
} from '@molecule/api-resource'

import { createResourceRouter, createServer } from '../index.js'

const ORIGIN = 'https://api.example.test'
const COOKIE_SECRET = '0123456789abcdef0123456789abcdef'

const log = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const order: string[] = []

/** Reads JSON bodies from the Fetch request, as the body parser bond does. */
const jsonBody: Middleware = async (request, _res, next) => {
  const req = request as MoleculeRequest
  order.push('body')
  const type = req.fetchRequest?.headers.get('content-type') ?? ''
  req.body = type.startsWith('application/json') ? await req.fetchRequest?.json() : {}
  next()
}

const cors: Middleware = (_req, response, next) => {
  const res = response as MoleculeResponse
  order.push('cors')
  res.setHeader('access-control-allow-origin', 'https://app.example.test')
  next()
}

const cookies = cookieParserFactory(COOKIE_SECRET)

function request(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}${path}`, init)
}

beforeEach(() => {
  vi.resetAllMocks()
  order.length = 0
  setLogger(log)
  setBodyParser(jsonBody)
  setCookieParser((req, res, next) => {
    order.push('cookies')
    return cookies(req, res, next)
  })
  setCors(cors)
})

describe('@molecule/api-server-default-hono createResourceRouter: routing', () => {
  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'routes %s to its own handler',
    async (method) => {
      const router = createResourceRouter()
      router.get('/items', (_req, res) => res.json({ via: 'GET' }))
      router.post('/items', (_req, res) => res.json({ via: 'POST' }))
      router.put('/items', (_req, res) => res.json({ via: 'PUT' }))
      router.patch('/items', (_req, res) => res.json({ via: 'PATCH' }))
      router.delete('/items', (_req, res) => res.json({ via: 'DELETE' }))

      const response = await router.app.fetch(request('/items', { method }))

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ via: method })
    },
  )

  it('routes other methods registered with on()', async () => {
    const router = createResourceRouter()
    router.on('OPTIONS', '/items', (req, res) => res.status(204).set({ allow: String(req.method) }))
    router.on('OPTIONS', '/done', (_req, res) => res.status(204).end())

    const response = await router.app.fetch(request('/done', { method: 'OPTIONS' }))

    expect(response.status).toBe(204)
  })

  it('exposes decoded path parameters, query values, headers, method and client address', async () => {
    const router = createResourceRouter({ clientAddress: () => '203.0.113.9' })
    router.get('/users/:userId/posts/:postId', (req, res) =>
      res.json({
        params: req.params,
        query: req.query,
        agent: req.headers['x-agent'],
        method: req.method,
        ip: req.ip,
        url: req.fetchRequest?.url,
      }),
    )

    const response = await router.app.fetch(
      request('/users/ada%20l/posts/42?tag=a&tag=b&q=hello%20world', {
        headers: { 'X-Agent': 'vitest' },
      }),
    )

    await expect(response.json()).resolves.toEqual({
      params: { userId: 'ada l', postId: '42' },
      query: { tag: ['a', 'b'], q: 'hello world' },
      agent: 'vitest',
      method: 'GET',
      ip: '203.0.113.9',
      url: `${ORIGIN}/users/ada%20l/posts/42?tag=a&tag=b&q=hello%20world`,
    })
  })

  it('passes the parsed body and cookies set by earlier middleware to the handler', async () => {
    const router = createResourceRouter()
    router.use(jsonBody, cookies)
    router.post('/echo', (req, res) =>
      res.status(201).json({ body: req.body, cookies: req.cookies }),
    )

    const response = await router.app.fetch(
      request('/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'theme=dark; lang=en' },
        body: JSON.stringify({ name: 'Ada' }),
      }),
    )

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual({
      body: { name: 'Ada' },
      cookies: { theme: 'dark', lang: 'en' },
    })
  })

  it('answers an unknown path or method with a plain 404 that keeps middleware headers', async () => {
    const router = createResourceRouter()
    router.use((_req, res, next) => {
      res.setHeader('x-request-id', 'r-1')
      next()
    })
    router.get('/items', (_req, res) => res.json([]))

    const missing = await router.app.fetch(request('/nope'))
    const wrongMethod = await router.app.fetch(request('/items', { method: 'DELETE' }))

    expect(missing.status).toBe(404)
    expect(missing.headers.get('x-request-id')).toBe('r-1')
    expect(missing.headers.get('content-type')).toBe('text/html; charset=utf-8')
    await expect(missing.text()).resolves.toBe('404 Not Found')
    expect(wrongMethod.status).toBe(404)
  })

  it('runs middleware in registration order and stops at the first response', async () => {
    const router = createResourceRouter()
    const step =
      (name: string): MoleculeRequestHandler =>
      (_req, _res, next) => {
        order.push(name)
        next()
      }
    router.use(step('global-1'), step('global-2'))
    router.get('/open', step('route-1'), step('route-2'), (_req, res) => res.send('done'))
    router.get('/closed', step('route-1'), (_req, res) => res.status(403).send('no'), step('never'))

    const open = await router.app.fetch(request('/open'))
    expect(order).toEqual(['global-1', 'global-2', 'route-1', 'route-2'])
    await expect(open.text()).resolves.toBe('done')

    order.length = 0
    const closed = await router.app.fetch(request('/closed'))
    expect(order).toEqual(['global-1', 'global-2', 'route-1'])
    expect(closed.status).toBe(403)
  })
})

describe('@molecule/api-server-default-hono createResourceRouter: responses', () => {
  it('sends JSON with its content type and byte length', async () => {
    const router = createResourceRouter()
    router.get('/json', (_req, res) => res.status(202).json({ ok: true }))

    const response = await router.app.fetch(request('/json'))

    expect(response.status).toBe(202)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('content-length')).toBe('11')
    await expect(response.text()).resolves.toBe('{"ok":true}')
  })

  it('picks a content type from the value given to send()', async () => {
    const router = createResourceRouter()
    router.get('/text', (_req, res) => res.send('<p>hi</p>'))
    router.get('/bytes', (_req, res) => res.send(new Uint8Array([1, 2, 3])))
    router.get('/object', (_req, res) => res.send({ a: 1 }))
    router.get('/empty', (_req, res) => res.send(null))
    router.get('/custom', (_req, res) => {
      res.setHeader('content-type', 'text/csv')
      res.send('a,b')
    })

    const text = await router.app.fetch(request('/text'))
    const bytes = await router.app.fetch(request('/bytes'))
    const object = await router.app.fetch(request('/object'))
    const empty = await router.app.fetch(request('/empty'))
    const custom = await router.app.fetch(request('/custom'))

    expect(text.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(bytes.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    expect(object.headers.get('content-type')).toBe('application/json; charset=utf-8')
    await expect(object.json()).resolves.toEqual({ a: 1 })
    expect(empty.status).toBe(200)
    await expect(empty.text()).resolves.toBe('')
    expect(custom.headers.get('content-type')).toBe('text/csv')
  })

  it('sets, reads and removes headers', async () => {
    const router = createResourceRouter()
    router.get('/headers', (_req, res) => {
      res.set({ 'x-one': '1', 'x-two': '2' })
      res.setHeader('X-Three', '3')
      res.removeHeader?.('x-two')
      res.json({ ok: true })
    })

    const response = await router.app.fetch(request('/headers'))

    expect(response.headers.get('x-one')).toBe('1')
    expect(response.headers.get('x-two')).toBeNull()
    expect(response.headers.get('x-three')).toBe('3')
  })

  it('redirects with a status and a Location header', async () => {
    const router = createResourceRouter()
    router.get('/old', (_req, res) => {
      res.status(302).setHeader('location', '/new')
      res.end()
    })

    const response = await router.app.fetch(request('/old'))

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/new')
    await expect(response.text()).resolves.toBe('')
  })

  it('sends 204 without a body or content type', async () => {
    const router = createResourceRouter()
    router.delete('/items/:id', (_req, res) => res.status(204).json({ ignored: true }))

    const response = await router.app.fetch(request('/items/1', { method: 'DELETE' }))

    expect(response.status).toBe(204)
    expect(response.headers.get('content-type')).toBeNull()
    expect(response.body).toBeNull()
  })

  it('sets, signs and clears cookies', async () => {
    const router = createResourceRouter()
    router.use(cookies)
    router.get('/login', (_req, res) => {
      res.cookie('plain', 'a b', { httpOnly: true, sameSite: 'lax' })
      res.cookie('session', 'user-42', { signed: true })
      res.clearCookie?.('old', { path: '/api' })
      res.json({ ok: true })
    })
    router.get('/me', (req, res) => res.json(req.signedCookies))

    const login = await router.app.fetch(request('/login'))
    const [plain, session, old] = login.headers.getSetCookie()

    expect(plain).toBe('plain=a%20b; Path=/; HttpOnly; SameSite=Lax')
    expect(session.startsWith('session=s%3Auser-42.')).toBe(true)
    expect(old).toContain('old=;')
    expect(old).toContain('Path=/api')
    expect(old).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT')

    const me = await router.app.fetch(
      request('/me', { headers: { cookie: session.split(';')[0] } }),
    )
    await expect(me.json()).resolves.toEqual({ session: 'user-42' })
  })

  it('streams written chunks', async () => {
    const router = createResourceRouter()
    router.get('/stream', (_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.write('data: first\n\n')
      res.write(new TextEncoder().encode('data: second\n\n'))
      res.end()
    })

    const response = await router.app.fetch(request('/stream'))

    expect(response.headers.get('content-type')).toBe('text/event-stream')
    await expect(response.text()).resolves.toBe('data: first\n\ndata: second\n\n')
  })

  it('answers HEAD with the headers of GET and no body', async () => {
    const router = createResourceRouter()
    router.get('/hello', (_req, res) => res.send('hello'))

    const response = await router.app.fetch(request('/hello', { method: 'HEAD' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('5')
    await expect(response.text()).resolves.toBe('')
  })
})

describe('@molecule/api-server-default-hono createResourceRouter: errors', () => {
  it('answers next("Unauthorized.") with a plain 401', async () => {
    const router = createResourceRouter()
    router.get('/private', (_req, _res, next) => next('Unauthorized.'))

    const response = await router.app.fetch(request('/private'))

    expect(response.status).toBe(401)
    await expect(response.text()).resolves.toBe('Unauthorized.')
    expect(log.error).not.toHaveBeenCalled()
  })

  it('answers a tagged error with its status, message and error key', async () => {
    const router = createResourceRouter()
    router.get('/conflict', (_req, _res, next) =>
      next(
        Object.assign(new Error('Already exists.'), { statusCode: 409, errorKey: 'item.exists' }),
      ),
    )
    router.get('/unavailable', () => {
      throw Object.assign(new Error('Not configured.'), {
        statusCode: 503,
        errorKey: 'config.missing',
      })
    })

    const conflict = await router.app.fetch(request('/conflict'))
    const unavailable = await router.app.fetch(request('/unavailable'))

    expect(conflict.status).toBe(409)
    expect(conflict.headers.get('content-type')).toBe('application/json; charset=utf-8')
    await expect(conflict.json()).resolves.toEqual({
      error: 'Already exists.',
      errorKey: 'item.exists',
    })
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith('Not configured.', { errorKey: 'config.missing' })
    expect(unavailable.status).toBe(503)
    expect(log.error).not.toHaveBeenCalled()
  })

  it.each([
    ['a thrown error', new Error('SELECT * FROM users WHERE password = hunter2')],
    [
      'a status code without an error key',
      Object.assign(new Error('hunter2'), { statusCode: 404 }),
    ],
    [
      'a status outside 400-599',
      Object.assign(new Error('hunter2'), { statusCode: 200, errorKey: 'x' }),
    ],
    ['a non-error value', { secret: 'hunter2' }],
  ])('redacts %s to a generic 500', async (_label, failure) => {
    const router = createResourceRouter()
    router.get('/boom', () => {
      throw failure
    })

    const response = await router.app.fetch(request('/boom'))
    const body = await response.text()

    expect(response.status).toBe(500)
    expect(body).toBe('{"error":"Internal Server Error"}')
    expect(log.error).toHaveBeenCalledWith('An API request failed.')
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('hunter2')
  })

  it('drops credentials a failed handler had prepared', async () => {
    const router = createResourceRouter()
    router.use((_req, res, next) => {
      res.setHeader('x-request-id', 'r-1')
      next()
    })
    router.get('/boom', (_req, res, next) => {
      res.setHeader('authorization', 'Bearer leak-me-not')
      res.cookie('session', 'leak-me-not', { httpOnly: true })
      next(new Error('failed'))
    })

    const response = await router.app.fetch(request('/boom'))

    expect(response.status).toBe(500)
    expect(response.headers.get('authorization')).toBeNull()
    expect(response.headers.getSetCookie()).toEqual([])
    expect(response.headers.get('x-request-id')).toBe('r-1')
  })

  it('keeps the JSON content type of an error when the failed handler had set another', async () => {
    const router = createResourceRouter()
    router.use((_req, _res, next) => next())
    router.get('/export', (_req, res) => {
      res.setHeader('content-type', 'text/csv')
      throw new Error('failed')
    })
    router.get('/tagged', (_req, res, next) => {
      res.setHeader('content-type', 'text/csv')
      next(Object.assign(new Error('Gone.'), { statusCode: 410, errorKey: 'item.gone' }))
    })

    const failed = await router.app.fetch(request('/export'))
    const tagged = await router.app.fetch(request('/tagged'))

    expect(failed.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(tagged.headers.get('content-type')).toBe('application/json; charset=utf-8')
    await expect(tagged.json()).resolves.toEqual({ error: 'Gone.', errorKey: 'item.gone' })
  })

  it('redacts an error thrown by a native Hono route', async () => {
    const router = createResourceRouter()
    router.app.get('/native', () => {
      throw new Error('hunter2')
    })

    const response = await router.app.fetch(request('/native'))

    expect(response.status).toBe(500)
    await expect(response.text()).resolves.toBe('{"error":"Internal Server Error"}')
  })
})

describe('@molecule/api-server-default-hono createServer', () => {
  it('serves /health with the security headers and mounts routes under /api', async () => {
    const app = await createServer({
      mount(router) {
        router.get('/ping', (_req, res) => res.json({ pong: true }))
      },
    })

    const health = await app.fetch(request('/health'))
    const ping = await app.fetch(request('/api/ping'))
    const unprefixed = await app.fetch(request('/ping'))

    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok', timestamp: expect.any(String) })
    expect(health.headers.get('x-content-type-options')).toBe('nosniff')
    expect(health.headers.get('x-frame-options')).toBe('DENY')
    expect(health.headers.get('x-xss-protection')).toBe('0')
    expect(health.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(health.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(health.headers.get('strict-transport-security')).toBeNull()
    await expect(ping.json()).resolves.toEqual({ pong: true })
    expect(ping.headers.get('x-frame-options')).toBe('DENY')
    expect(ping.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
    expect(unprefixed.status).toBe(404)
    expect(unprefixed.headers.get('x-frame-options')).toBe('DENY')
  })

  it('adds HSTS in production', async () => {
    const app = await createServer({ production: true, mount() {} })

    const health = await app.fetch(request('/health'))

    expect(health.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains; preload',
    )
  })

  it('runs setup first, then the body parser, cookie parser and CORS before each route', async () => {
    const app = await createServer({
      setup: async () => {
        order.push('setup')
      },
      async mount(router) {
        order.push('mount')
        router.post('/echo', (req, res) => {
          order.push('handler')
          res.json({ body: req.body, ip: req.ip })
        })
      },
      clientAddress: (fetchRequest) => fetchRequest.headers.get('x-real-ip') ?? undefined,
    })
    expect(order).toEqual(['setup', 'mount'])

    order.length = 0
    const response = await app.fetch(
      request('/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7' },
        body: '{"a":1}',
      }),
    )

    expect(order).toEqual(['body', 'cookies', 'cors', 'handler'])
    await expect(response.json()).resolves.toEqual({ body: { a: 1 }, ip: '198.51.100.7' })
  })

  it('gives beforeBodyParser routes the unread body, after CORS and cookies', async () => {
    const app = await createServer({
      beforeBodyParser(hono) {
        hono.post('/webhooks/raw', async (context) => {
          order.push('webhook')
          return context.json({ raw: await context.req.raw.text() })
        })
      },
      mount(router) {
        router.post('/echo', (req, res) => res.json(req.body))
      },
    })

    const webhook = await app.fetch(
      request('/webhooks/raw', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"signed": "payload"}',
      }),
    )

    expect(order).toEqual(['cors', 'cookies', 'webhook'])
    await expect(webhook.json()).resolves.toEqual({ raw: '{"signed": "payload"}' })
    expect(webhook.headers.get('access-control-allow-origin')).toBe('https://app.example.test')

    order.length = 0
    const echo = await app.fetch(
      request('/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      }),
    )
    expect(order).toEqual(['cors', 'cookies', 'body'])
    await expect(echo.json()).resolves.toEqual({ a: 1 })
  })

  it('mounts the router that mount returns', async () => {
    const app = await createServer({
      mount() {
        const other = createResourceRouter()
        other.get('/other', (_req, res) => res.send('other'))
        return other
      },
    })

    const response = await app.fetch(request('/api/other'))

    await expect(response.text()).resolves.toBe('other')
  })

  it('fails to start when setup rejects', async () => {
    const mount = vi.fn()

    await expect(
      createServer({
        setup: () => Promise.reject(new Error('database unreachable')),
        mount,
      }),
    ).rejects.toThrow('database unreachable')
    expect(mount).not.toHaveBeenCalled()
  })
})
