import express from 'express'

import type { MoleculeRequest, MoleculeRequestHandler } from '@molecule/api-resource'

import { sendSanitizedError } from './error.js'
import { ResourceResponse } from './response.js'
import type { CreateServerOptions, NestAdaptedRequest, ResourceRouter } from './types.js'

/** Shared adapted Molecule request/response pair for one NestJS Express request. */
export interface Exchange {
  readonly request: NestAdaptedRequest
  readonly response: ResourceResponse
}

const exchanges = new WeakMap<express.Request, Exchange>()

/** Collects query parameters matching Express, Hono, and Fastify repeated-key conventions. */
function parseQuery(rawUrl: string): MoleculeRequest['query'] {
  const queryIndex = rawUrl.indexOf('?')
  const values: Record<string, string | string[]> = Object.create(null)
  if (queryIndex < 0) return values
  const search = new URLSearchParams(rawUrl.slice(queryIndex + 1))
  for (const [name, value] of search) {
    const current = values[name]
    values[name] = current === undefined ? value : [current, value].flat()
  }
  return values
}

/**
 * Returns (creating once per request) the shared Molecule exchange for a NestJS Express request.
 * @param expressRequest - Incoming Express request.
 * @param expressResponse - Outgoing Express response.
 * @param clientAddress - Optional custom client IP resolver.
 * @returns The shared {@link Exchange}.
 */
export function exchangeFor(
  expressRequest: express.Request,
  expressResponse: express.Response,
  clientAddress?: CreateServerOptions['clientAddress'],
): Exchange {
  const existing = exchanges.get(expressRequest)
  if (existing) return existing

  const rawUrl = expressRequest.originalUrl || expressRequest.url
  const queryIndex = rawUrl.indexOf('?')
  const path = queryIndex < 0 ? rawUrl : rawUrl.slice(0, queryIndex)
  const headers = Object.assign(Object.create(null), expressRequest.headers)

  let parsedParams: MoleculeRequest['params'] | undefined
  const request: NestAdaptedRequest = {
    nestRequest: expressRequest,
    raw: expressRequest,
    url: rawUrl,
    originalUrl: rawUrl,
    path,
    method: expressRequest.method,
    headers,
    body: undefined,
    query: parseQuery(rawUrl),
    get params(): MoleculeRequest['params'] {
      if (parsedParams) return parsedParams
      const rawParams = expressRequest.params
      return typeof rawParams === 'object' && rawParams !== null
        ? (rawParams as Record<string, unknown>)
        : Object.create(null)
    },
    set params(value: MoleculeRequest['params']) {
      parsedParams = value
    },
    ip: clientAddress ? clientAddress(expressRequest) : expressRequest.ip,
    on(event, listener) {
      if (event === 'close' || event === 'aborted') {
        expressRequest.once(event, listener)
      }
    },
  }

  const response = new ResourceResponse(request)
  response.attachExpressResponse(expressResponse, expressRequest.method === 'HEAD')
  expressResponse.once('finish', () => response.emitFinish())
  expressResponse.once('close', () => response.emitFinish())

  const exchange: Exchange = { request, response }
  exchanges.set(expressRequest, exchange)
  return exchange
}

/** Runs one Molecule middleware or route handler supporting sync, Promise, and callback forms. */
function runSingleHandler(
  handler: MoleculeRequestHandler,
  exchange: Exchange,
): Promise<'next' | 'sent'> {
  return new Promise<'next' | 'sent'>((resolve, reject) => {
    let settled = false
    const done = (outcome: 'next' | 'sent', error?: unknown): void => {
      if (settled) return
      settled = true
      if (error !== undefined && error !== null) reject(error)
      else resolve(outcome)
    }

    exchange.response.onSent(() => done('sent'))

    let result: void | Promise<void>
    try {
      result = handler(exchange.request, exchange.response, (error?: unknown) => {
        if (error !== undefined && error !== null) done('next', error)
        else done('next')
      })
    } catch (error) {
      done('next', error)
      return
    }

    if (result && typeof (result as Promise<void>).then === 'function') {
      ;(result as Promise<void>).then(
        () => {
          if (exchange.response.sent) done('sent')
        },
        (error: unknown) => {
          done('next', error)
        },
      )
    }
  })
}

/**
 * Executes an ordered chain of Molecule handlers against a NestJS Express request/response pair.
 * Stops early once any handler sends a response, and routes errors through {@link sendSanitizedError}.
 * @param handlers - Ordered Molecule middlewares/handlers.
 * @param exchange - Shared request/response exchange.
 * @param res - Express response to flush if the chain sends a response or error.
 * @returns `true` if a response was sent (or error rendered); `false` if the chain called `next()`.
 */
export async function runMiddlewareChain(
  handlers: readonly MoleculeRequestHandler[],
  exchange: Exchange,
  res: express.Response,
): Promise<boolean> {
  const isHead = exchange.request.method === 'HEAD'
  try {
    for (const handler of handlers) {
      if (exchange.response.sent) {
        exchange.response.flushToExpress(res, isHead)
        return true
      }
      const outcome = await runSingleHandler(handler, exchange)
      if (outcome === 'sent' || exchange.response.sent) {
        exchange.response.flushToExpress(res, isHead)
        return true
      }
    }
    return false
  } catch (error) {
    sendSanitizedError(error, exchange.request, exchange.response)
    exchange.response.flushToExpress(res, isHead)
    return true
  }
}

/** Normalizes a Molecule route path for Express 5 routing. */
function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/'
  return path.startsWith('/') ? path : `/${path}`
}

type RouterMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options'

const KNOWN_METHODS = new Set<RouterMethod>([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
])

/**
 * Creates a NestJS-backed router for framework-neutral Molecule middleware and resource handlers.
 * Routes, `router.use(...)` middlewares, and `router.route(prefix, child)` sub-routers are compiled
 * onto an Express `Router({ mergeParams: true })` mounted inside the NestJS application.
 * @param options - Optional client IP resolver.
 * @returns A {@link ResourceRouter} ready for Molecule route registration.
 */
export function createResourceRouter(
  options: Pick<CreateServerOptions, 'clientAddress'> = {},
): ResourceRouter {
  const expressRouter = express.Router({ mergeParams: true })

  const wrapHandlers = (handlers: MoleculeRequestHandler[]): express.RequestHandler => {
    return (req, res, next) => {
      const exchange = exchangeFor(req, res, options.clientAddress)
      void runMiddlewareChain(handlers, exchange, res).then(
        (handled) => {
          if (handled || exchange.response.sent) {
            exchange.response.flushToExpress(res, req.method === 'HEAD')
            return
          }
          next()
        },
        (error: unknown) => next(error),
      )
    }
  }

  const on = (
    method: string | string[],
    path: string,
    ...handlers: MoleculeRequestHandler[]
  ): void => {
    const normalizedPath = normalizeRoutePath(path)
    const handler = wrapHandlers(handlers)
    const methods = (Array.isArray(method) ? method : [method]).map((item) => item.toLowerCase())
    for (const verb of methods) {
      if (KNOWN_METHODS.has(verb as RouterMethod)) {
        expressRouter[verb as RouterMethod](normalizedPath, handler)
      } else {
        const expected = verb.toUpperCase()
        expressRouter.all(normalizedPath, (req, res, next) => {
          if (req.method.toUpperCase() !== expected) {
            next()
            return
          }
          handler(req, res, next)
        })
      }
    }
  }

  return {
    use: (...handlers) => {
      expressRouter.use(wrapHandlers(handlers))
    },
    on,
    get: (path, ...handlers) => on('GET', path, ...handlers),
    post: (path, ...handlers) => on('POST', path, ...handlers),
    put: (path, ...handlers) => on('PUT', path, ...handlers),
    patch: (path, ...handlers) => on('PATCH', path, ...handlers),
    delete: (path, ...handlers) => on('DELETE', path, ...handlers),
    head: (path, ...handlers) => on('HEAD', path, ...handlers),
    options: (path, ...handlers) => on('OPTIONS', path, ...handlers),
    route: (prefix, child) => {
      const normalizedPrefix = normalizeRoutePath(prefix)
      if (normalizedPrefix === '/') {
        expressRouter.use(child.expressRouter)
      } else {
        expressRouter.use(normalizedPrefix, child.expressRouter)
      }
    },
    expressRouter,
  }
}
