import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CorsOptions, Middleware } from '@molecule/api-middleware-cors'

import { corsFactory, provider } from '../index.js'

const APP = 'https://app.example.test'
const EVIL = 'https://evil.example.test'

function createResponse() {
  const headers = new Map<string, string>()
  const response = {
    headers,
    statusCode: 200,
    ended: false,
    status(code: number) {
      response.statusCode = code
      return response
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value)
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    end() {
      response.ended = true
    },
  }
  return response
}

async function send(middleware: Middleware, method: string, headers: Record<string, string>) {
  const response = createResponse()
  const next = vi.fn<(error?: unknown) => void>()
  await Promise.resolve(middleware({ method, headers }, response, next))
  return { response, next, header: (name: string) => response.headers.get(name) }
}

function get(options: CorsOptions, origin?: string) {
  return send(corsFactory(options), 'GET', origin === undefined ? {} : { origin })
}

function preflight(options: CorsOptions, headers: Record<string, string> = {}) {
  return send(corsFactory(options), 'OPTIONS', {
    origin: APP,
    'access-control-request-method': 'POST',
    ...headers,
  })
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('@molecule/api-middleware-cors-hono allowed origins', () => {
  it('answers a wildcard policy with * and no Vary header', async () => {
    const { header, next, response } = await get({ origin: '*' }, APP)

    expect(header('access-control-allow-origin')).toBe('*')
    expect(header('vary')).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith()
    expect(response.ended).toBe(false)
  })

  it('answers an exact string origin with that origin and Vary: Origin', async () => {
    const { header } = await get({ origin: APP }, APP)

    expect(header('access-control-allow-origin')).toBe(APP)
    expect(header('vary')).toBe('Origin')
  })

  it('reflects an origin found in an allowlist', async () => {
    const options = { origin: [APP, 'https://admin.example.test'] }

    expect((await get(options, APP)).header('access-control-allow-origin')).toBe(APP)
    expect(
      (await get(options, 'https://admin.example.test')).header('access-control-allow-origin'),
    ).toBe('https://admin.example.test')
  })

  it('reflects an origin matching a regular expression', async () => {
    const options = { origin: /^https:\/\/[a-z]+\.example\.test$/ }

    expect((await get(options, APP)).header('access-control-allow-origin')).toBe(APP)
    expect(
      (await get(options, 'https://app.example.test.evil.io')).header(
        'access-control-allow-origin',
      ),
    ).toBeUndefined()
  })

  it('reflects an origin approved by a callback', async () => {
    const decide = vi.fn<
      (origin: string | undefined, done: (error: Error | null, allow?: boolean) => void) => void
    >((origin, done) => done(null, origin === APP))

    const allowed = await send(corsFactory({ origin: decide }), 'GET', { origin: APP })
    const denied = await send(corsFactory({ origin: decide }), 'GET', { origin: EVIL })

    expect(decide).toHaveBeenCalledWith(APP, expect.any(Function))
    expect(allowed.header('access-control-allow-origin')).toBe(APP)
    expect(allowed.header('vary')).toBe('Origin')
    expect(denied.header('access-control-allow-origin')).toBeUndefined()
    expect(denied.next).toHaveBeenCalledWith()
  })

  it('rejects with the error an origin callback reports, without continuing', async () => {
    const failure = new Error('origin lookup failed')
    const middleware = corsFactory({ origin: (_origin, done) => done(failure) })
    const response = createResponse()
    const next = vi.fn<(error?: unknown) => void>()

    await expect(
      Promise.resolve(middleware({ method: 'GET', headers: { origin: APP } }, response, next)),
    ).rejects.toBe(failure)
    expect(next).not.toHaveBeenCalled()
    expect(response.headers.size).toBe(0)
  })
})

describe('@molecule/api-middleware-cors-hono disallowed origins', () => {
  it('sends no Access-Control-Allow-Origin but still continues and varies on Origin', async () => {
    const { header, next, response } = await get({ origin: [APP], credentials: true }, EVIL)

    expect(header('access-control-allow-origin')).toBeUndefined()
    expect(header('vary')).toBe('Origin')
    expect(next).toHaveBeenCalledTimes(1)
    expect(response.ended).toBe(false)
  })

  it('sends no Access-Control-Allow-Origin when the request has no Origin', async () => {
    const { header, next } = await get({ origin: [APP] })

    expect(header('access-control-allow-origin')).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('adds no CORS headers at all when origin is false', async () => {
    const { response, next } = await get({ origin: false }, APP)

    expect(response.headers.size).toBe(0)
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('@molecule/api-middleware-cors-hono preflight', () => {
  it('ends an OPTIONS request with 204 and the default methods', async () => {
    const { header, next, response } = await preflight({ origin: [APP] })

    expect(next).not.toHaveBeenCalled()
    expect(response.ended).toBe(true)
    expect(response.statusCode).toBe(204)
    expect(header('access-control-allow-origin')).toBe(APP)
    expect(header('access-control-allow-methods')).toBe('GET,HEAD,PUT,PATCH,POST,DELETE')
    expect(header('content-length')).toBe('0')
  })

  it('lists configured methods given as a list or a string', async () => {
    expect(
      (await preflight({ origin: [APP], methods: ['GET', 'POST'] })).header(
        'access-control-allow-methods',
      ),
    ).toBe('GET,POST')
    expect(
      (await preflight({ origin: [APP], methods: 'PUT' })).header('access-control-allow-methods'),
    ).toBe('PUT')
  })

  it('reflects the requested headers when none are configured', async () => {
    const { header } = await preflight(
      { origin: [APP] },
      { 'access-control-request-headers': 'authorization,content-type' },
    )

    expect(header('access-control-allow-headers')).toBe('authorization,content-type')
    expect(header('vary')).toBe('Origin, Access-Control-Request-Headers')
  })

  it('sends only the configured allowed headers', async () => {
    const { header } = await preflight(
      { origin: [APP], allowedHeaders: ['Content-Type', 'X-Requested-With'] },
      { 'access-control-request-headers': 'x-anything' },
    )

    expect(header('access-control-allow-headers')).toBe('Content-Type,X-Requested-With')
    expect(header('vary')).toBe('Origin')
  })

  it('sends Access-Control-Max-Age when configured, including zero', async () => {
    expect((await preflight({ origin: [APP], maxAge: 600 })).header('access-control-max-age')).toBe(
      '600',
    )
    expect((await preflight({ origin: [APP], maxAge: 0 })).header('access-control-max-age')).toBe(
      '0',
    )
    expect((await preflight({ origin: [APP] })).header('access-control-max-age')).toBeUndefined()
  })

  it('uses a custom success status', async () => {
    const { response } = await preflight({ origin: [APP], optionsSuccessStatus: 200 })

    expect(response.statusCode).toBe(200)
    expect(response.ended).toBe(true)
  })

  it('passes the preflight on when preflightContinue is set', async () => {
    const { response, next, header } = await preflight({ origin: [APP], preflightContinue: true })

    expect(next).toHaveBeenCalledTimes(1)
    expect(response.ended).toBe(false)
    expect(header('access-control-allow-methods')).toBe('GET,HEAD,PUT,PATCH,POST,DELETE')
  })

  it('gives a disallowed origin no allow-origin header on its preflight', async () => {
    const { header, response } = await preflight({ origin: [APP] }, { origin: EVIL })

    expect(header('access-control-allow-origin')).toBeUndefined()
    expect(response.statusCode).toBe(204)
  })
})

describe('@molecule/api-middleware-cors-hono credentials and exposed headers', () => {
  it('allows credentials for an allowlisted origin and varies on Origin', async () => {
    const { header } = await get({ origin: [APP], credentials: true }, APP)

    expect(header('access-control-allow-origin')).toBe(APP)
    expect(header('access-control-allow-credentials')).toBe('true')
    expect(header('vary')).toBe('Origin')
  })

  it('omits the credentials header when credentials are off', async () => {
    const { header } = await get({ origin: [APP] }, APP)

    expect(header('access-control-allow-credentials')).toBeUndefined()
  })

  it.each([
    ['a wildcard', '*'],
    ['no origin option', undefined],
    ['origin: true', true],
  ])('refuses credentials with %s', (_label, origin) => {
    expect(() => corsFactory({ credentials: true, origin })).toThrow(
      'Credentialed CORS requires an explicit origin allowlist.',
    )
  })

  it('exposes headers given as a string or a list, on plain and preflight requests', async () => {
    const asString = await get({ origin: [APP], exposedHeaders: 'authorization, x-total' }, APP)
    const asList = await preflight({ origin: [APP], exposedHeaders: ['ETag', 'X-Total'] })
    const none = await get({ origin: [APP] }, APP)

    expect(asString.header('access-control-expose-headers')).toBe('authorization, x-total')
    expect(asList.header('access-control-expose-headers')).toBe('ETag,X-Total')
    expect(none.header('access-control-expose-headers')).toBeUndefined()
  })
})

describe('@molecule/api-middleware-cors-hono default provider', () => {
  it('allows the native app origins with credentials and exposes the session headers', async () => {
    const { header, next } = await send(provider, 'GET', { origin: 'capacitor://localhost' })

    expect(header('access-control-allow-origin')).toBe('capacitor://localhost')
    expect(header('access-control-allow-credentials')).toBe('true')
    expect(header('access-control-expose-headers')).toBe('authorization, set-authorization')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('does not allow a web origin that was never configured', async () => {
    const { header } = await send(provider, 'GET', { origin: APP })

    expect(header('access-control-allow-origin')).toBeUndefined()
  })
})
