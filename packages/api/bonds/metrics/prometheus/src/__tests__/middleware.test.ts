import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import { BOND_TYPE, setProvider } from '@molecule/api-metrics'

import {
  createHttpMetricsMiddleware,
  createMetricsHandler,
  createProvider,
  DEFAULT_EXCLUDED_PATHS,
  expressRouteTemplate,
  HTTP_METRIC_LABEL_NAMES,
  HTTP_REQUEST_DURATION_SECONDS,
  HTTP_REQUESTS_TOTAL,
  type HttpMetricsRequest,
  OPENMETRICS_CONTENT_TYPE,
  PROMETHEUS_CONTENT_TYPE,
  UNMATCHED_ROUTE,
} from '../index.js'

class FakeResponse extends EventEmitter {
  statusCode = 200
}

const requestsLine = (method: string, route: string, status: string, count: number): string =>
  `${HTTP_REQUESTS_TOTAL}{method="${method}",route="${route}",status_code="${status}"} ${count}`

/** Runs one request through the middleware and finishes it. */
const run = (
  middleware: ReturnType<typeof createHttpMetricsMiddleware>,
  req: HttpMetricsRequest,
  statusCode = 200,
): { next: Mock<() => void> } => {
  const res = new FakeResponse()
  const next = vi.fn<() => void>()
  middleware(req, res, next)
  res.statusCode = statusCode
  res.emit('finish')
  return { next }
}

afterEach(() => {
  vi.restoreAllMocks()
  unbond(BOND_TYPE)
})

describe('createHttpMetricsMiddleware', () => {
  it('exposes the metric names, labels and defaults it uses', () => {
    expect(HTTP_REQUESTS_TOTAL).toBe('http_requests_total')
    expect(HTTP_REQUEST_DURATION_SECONDS).toBe('http_request_duration_seconds')
    expect(HTTP_METRIC_LABEL_NAMES).toEqual(['method', 'route', 'status_code'])
    expect(UNMATCHED_ROUTE).toBe('unmatched')
    expect(DEFAULT_EXCLUDED_PATHS).toEqual(['/metrics', '/health'])
  })

  it('records count and duration by method, route template and status on finish', () => {
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValueOnce(1000).mockReturnValueOnce(1150)
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p, buckets: [0.1, 0.5] })

    const res = new FakeResponse()
    const next = vi.fn()
    const req: HttpMetricsRequest = { method: 'get', path: '/api/users/42', url: '/api/users/42' }
    middleware(req, res, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith()
    expect(p.render()).not.toContain('route=')

    // Express sets these while routing, before the response finishes.
    req.baseUrl = '/api'
    req.route = { path: '/users/:id' }
    res.statusCode = 201
    res.emit('finish')

    const text = p.render()
    expect(text).toContain(requestsLine('GET', '/api/users/:id', '201', 1))
    const labels = 'method="GET",route="/api/users/:id",status_code="201"'
    expect(text).toContain(`${HTTP_REQUEST_DURATION_SECONDS}_bucket{${labels},le="0.1"} 0`)
    expect(text).toContain(`${HTTP_REQUEST_DURATION_SECONDS}_bucket{${labels},le="0.5"} 1`)
    expect(text).toContain(`${HTTP_REQUEST_DURATION_SECONDS}_sum{${labels}} 0.15`)
    expect(text).toContain(`${HTTP_REQUEST_DURATION_SECONDS}_count{${labels}} 1`)
    expect(text).not.toContain('/api/users/42')
  })

  it('records requests no route matched as "unmatched", keeping series bounded', () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p })
    for (let id = 1; id <= 50; id += 1) {
      run(middleware, { method: 'GET', path: `/users/${id}` }, 404)
    }
    const text = p.render()
    expect(text).toContain(requestsLine('GET', UNMATCHED_ROUTE, '404', 50))
    expect(text.match(/^http_requests_total\{/gm)).toHaveLength(1)
  })

  it('normalises unknown methods and out-of-range status codes', () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p })
    run(middleware, { method: 'PROPFIND', path: '/a' }, 207)
    run(middleware, { path: '/a' }, 0)
    run(middleware, { method: 'delete', path: '/a' }, 1000)
    run(middleware, { method: 'GET', path: '/a' }, 200.5)

    const text = p.render()
    expect(text).toContain(requestsLine('OTHER', UNMATCHED_ROUTE, '207', 1))
    expect(text).toContain(requestsLine('OTHER', UNMATCHED_ROUTE, 'unknown', 1))
    expect(text).toContain(requestsLine('DELETE', UNMATCHED_ROUTE, 'unknown', 1))
    expect(text).toContain(requestsLine('GET', UNMATCHED_ROUTE, 'unknown', 1))
  })

  it('skips the default excluded paths, also when only url (with a query) is set', () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p })
    const { next } = run(middleware, { method: 'GET', path: '/metrics' })
    run(middleware, { method: 'GET', url: '/health?probe=fly' })
    expect(next).toHaveBeenCalledTimes(1)
    expect(p.render()).not.toContain(`${HTTP_REQUESTS_TOTAL}{`)
  })

  it('uses custom excludePaths instead of the defaults', () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p, excludePaths: ['/internal'] })
    run(middleware, { method: 'GET', path: '/internal' })
    run(middleware, { method: 'GET', path: '/metrics' })
    expect(p.render()).toContain(requestsLine('GET', UNMATCHED_ROUTE, '200', 1))
  })

  it('uses a custom route labeller, falling back to "unmatched" for an empty result', () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({
      provider: p,
      route: (req) => (req.path === '/rpc' ? 'rpc' : ''),
    })
    run(middleware, { method: 'POST', path: '/rpc' })
    run(middleware, { method: 'POST', path: '/other' })
    const text = p.render()
    expect(text).toContain(requestsLine('POST', 'rpc', '200', 1))
    expect(text).toContain(requestsLine('POST', UNMATCHED_ROUTE, '200', 1))
  })

  it('logs instead of throwing when recording fails inside the finish listener', () => {
    const warn = vi.fn()
    bond('logger', { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() })
    try {
      const middleware = createHttpMetricsMiddleware({
        provider: createProvider(),
        route: () => {
          throw new Error('labeller broke')
        },
      })
      expect(() => run(middleware, { method: 'GET', path: '/a' })).not.toThrow()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toMatch(/failed to record HTTP request metrics/)
      expect(warn.mock.calls[0][1]).toEqual({ error: new Error('labeller broke') })
    } finally {
      unbond('logger')
    }
  })

  it('records into the bonded provider when none is passed, following re-bonds', () => {
    const middleware = createHttpMetricsMiddleware()
    const first = createProvider()
    setProvider(first)
    run(middleware, { method: 'GET', path: '/a' })

    const second = createProvider()
    setProvider(second)
    run(middleware, { method: 'GET', path: '/a' })
    run(middleware, { method: 'GET', path: '/a' })

    expect(first.render()).toContain(requestsLine('GET', UNMATCHED_ROUTE, '200', 1))
    expect(second.render()).toContain(requestsLine('GET', UNMATCHED_ROUTE, '200', 2))
  })

  it('fails the request with an error naming the fix when no provider is bonded', () => {
    const middleware = createHttpMetricsMiddleware()
    const next = vi.fn()
    expect(() => middleware({ method: 'GET', path: '/a' }, new FakeResponse(), next)).toThrow(
      /No metrics provider bonded/,
    )
    expect(next).not.toHaveBeenCalled()
  })

  it('validates its metrics against an explicit provider at creation', () => {
    const p = createProvider()
    p.gauge({ name: HTTP_REQUESTS_TOTAL, help: 'Something else.' })
    expect(() => createHttpMetricsMiddleware({ provider: p })).toThrow(
      /"http_requests_total" is already registered with a different definition/,
    )
    expect(() =>
      createHttpMetricsMiddleware({ provider: createProvider(), buckets: [NaN] }),
    ).toThrow(/finite number/)
  })

  it('can be created more than once on one provider', () => {
    const p = createProvider()
    const a = createHttpMetricsMiddleware({ provider: p })
    const b = createHttpMetricsMiddleware({ provider: p })
    run(a, { method: 'GET', path: '/x' })
    run(b, { method: 'GET', path: '/x' })
    expect(p.render()).toContain(requestsLine('GET', UNMATCHED_ROUTE, '200', 2))
  })

  it('honours the provider prefix and default labels', () => {
    const p = createProvider({ prefix: 'shop_', defaultLabels: { service: 'api' } })
    run(createHttpMetricsMiddleware({ provider: p }), { method: 'GET', path: '/x' })
    expect(p.render()).toContain(
      'shop_http_requests_total{method="GET",route="unmatched",status_code="200",service="api"} 1',
    )
  })
})

describe('expressRouteTemplate', () => {
  it('joins the router mount path and the route template', () => {
    expect(expressRouteTemplate({ baseUrl: '/api', route: { path: '/users/:id' } })).toBe(
      '/api/users/:id',
    )
    expect(expressRouteTemplate({ route: { path: '/health' } })).toBe('/health')
  })

  it('stringifies non-string route paths (RegExp, arrays) and reports no match otherwise', () => {
    expect(expressRouteTemplate({ route: { path: /^\/files\/.*$/ } })).toBe('/^\\/files\\/.*$/')
    expect(expressRouteTemplate({ route: { path: ['/a', '/b'] } })).toBe('/a,/b')
    expect(expressRouteTemplate({})).toBeUndefined()
    expect(expressRouteTemplate({ route: {} })).toBeUndefined()
    expect(expressRouteTemplate({ route: { path: '' } })).toBeUndefined()
  })
})

describe('createMetricsHandler', () => {
  const fakeResponse = (): {
    statusCode?: number
    setHeader: Mock<(name: string, value: string) => void>
    end: Mock<(body: string) => void>
  } => ({ statusCode: undefined, setHeader: vi.fn(), end: vi.fn() })

  it('responds 200 with the exposition text and its content type', () => {
    const p = createProvider()
    p.counter({ name: 'served_total', help: 'Served.' }).inc()
    const res = fakeResponse()
    createMetricsHandler({ provider: p })({}, res)

    expect(res.statusCode).toBe(200)
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', PROMETHEUS_CONTENT_TYPE)
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(res.end).toHaveBeenCalledWith(p.render())
    expect(res.end.mock.calls[0][0]).toContain('served_total 1')
  })

  it('uses the OpenMetrics content type for an OpenMetrics provider', () => {
    const res = fakeResponse()
    createMetricsHandler({ provider: createProvider({ format: 'openmetrics' }) })({}, res)
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', OPENMETRICS_CONTENT_TYPE)
    expect(res.end).toHaveBeenCalledWith('# EOF\n')
  })

  it('renders the bonded provider by default and throws when none is bonded', () => {
    const handler = createMetricsHandler()
    expect(() => handler({}, fakeResponse())).toThrow(/No metrics provider bonded/)

    const p = createProvider()
    p.gauge({ name: 'bonded_gauge', help: 'B.' }).set(9)
    setProvider(p)
    const res = fakeResponse()
    handler({}, res)
    expect(res.end.mock.calls[0][0]).toContain('bonded_gauge 9')
  })
})

describe('with a real node:http server', () => {
  let close: (() => Promise<void>) | undefined

  beforeEach(() => {
    close = undefined
  })

  afterEach(async () => {
    await close?.()
  })

  it('records real requests and serves them on /metrics', async () => {
    const p = createProvider()
    const middleware = createHttpMetricsMiddleware({ provider: p })
    const handler = createMetricsHandler({ provider: p })
    const server = createServer((req, res) => {
      middleware(req, res, () => {
        if (req.url === '/metrics') {
          handler(req, res)
          return
        }
        res.statusCode = req.url === '/missing' ? 404 : 200
        res.end('ok')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    close = () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      })
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`

    await (await fetch(`${base}/orders?page=2`)).text()
    await (await fetch(`${base}/orders?page=3`, { method: 'POST' })).text()
    await (await fetch(`${base}/missing`)).text()
    const scrape = await fetch(`${base}/metrics`)
    const body = await scrape.text()

    expect(scrape.status).toBe(200)
    expect(scrape.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE)
    expect(body).toContain(requestsLine('GET', UNMATCHED_ROUTE, '200', 1))
    expect(body).toContain(requestsLine('POST', UNMATCHED_ROUTE, '200', 1))
    expect(body).toContain(requestsLine('GET', UNMATCHED_ROUTE, '404', 1))
    expect(body).toMatch(
      /^http_request_duration_seconds_count\{method="GET",route="unmatched",status_code="200"\} 1$/m,
    )
    expect(body).not.toContain('/metrics')
    expect(body).not.toContain('page=')
  })
})
