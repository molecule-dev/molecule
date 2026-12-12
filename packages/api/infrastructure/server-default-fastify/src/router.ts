import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  HTTPMethods,
} from 'fastify'

import type { MoleculeRequest, MoleculeRequestHandler } from '@molecule/api-resource'

import { sendSanitizedError } from './error.js'
import { ResourceResponse } from './response.js'
import type { CreateServerOptions, FastifyAdaptedRequest, ResourceRouter } from './types.js'

/** Shared adapted Molecule request/response pair for one Fastify request. */
export interface Exchange {
  readonly request: FastifyAdaptedRequest
  readonly response: ResourceResponse
}

const exchanges = new WeakMap<FastifyRequest, Exchange>()

/** Collects query parameters matching Express and Hono repeated-key conventions. */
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
 * Returns (creating once per request) the shared Molecule exchange for a Fastify 5 request.
 * @param fastifyRequest - Incoming Fastify request.
 * @param fastifyReply - Outgoing Fastify reply.
 * @param clientAddress - Optional custom client IP resolver.
 * @returns The shared {@link Exchange}.
 */
export function exchangeFor(
  fastifyRequest: FastifyRequest,
  fastifyReply: FastifyReply,
  clientAddress?: CreateServerOptions['clientAddress'],
): Exchange {
  const existing = exchanges.get(fastifyRequest)
  if (existing) return existing

  const rawUrl = fastifyRequest.url
  const queryIndex = rawUrl.indexOf('?')
  const path = queryIndex < 0 ? rawUrl : rawUrl.slice(0, queryIndex)
  const headers = Object.assign(Object.create(null), fastifyRequest.headers)

  let parsedParams: MoleculeRequest['params'] | undefined
  const request: FastifyAdaptedRequest = {
    fastifyRequest,
    raw: fastifyRequest.raw,
    url: rawUrl,
    originalUrl: rawUrl,
    path,
    method: fastifyRequest.method,
    headers,
    body: undefined,
    query: parseQuery(rawUrl),
    get params(): MoleculeRequest['params'] {
      if (parsedParams) return parsedParams
      const rawParams = fastifyRequest.params
      return typeof rawParams === 'object' && rawParams !== null
        ? (rawParams as Record<string, unknown>)
        : Object.create(null)
    },
    set params(value: MoleculeRequest['params']) {
      parsedParams = value
    },
    ip: clientAddress ? clientAddress(fastifyRequest) : fastifyRequest.ip,
    on(event, listener) {
      if (event === 'close' || event === 'aborted') {
        fastifyRequest.raw.once(event, listener)
      }
    },
  }

  const response = new ResourceResponse(request)
  response.onStreamStart(() => {
    response.flushToReply(fastifyReply, fastifyRequest.method === 'HEAD')
  })

  const exchange: Exchange = { request, response }
  exchanges.set(fastifyRequest, exchange)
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
 * Executes an ordered chain of Molecule handlers against a Fastify request/reply pair.
 * Stops early once any handler sends a response, and routes errors through {@link sendSanitizedError}.
 * @param handlers - Ordered Molecule middlewares/handlers.
 * @param exchange - Shared request/response exchange.
 * @param reply - Fastify reply to flush if the chain sends a response or error.
 * @returns `true` if a response was sent (or error rendered); `false` if the chain called `next()`.
 */
export async function runMiddlewareChain(
  handlers: readonly MoleculeRequestHandler[],
  exchange: Exchange,
  reply: FastifyReply,
): Promise<boolean> {
  const isHead = exchange.request.method === 'HEAD'
  try {
    for (const handler of handlers) {
      if (exchange.response.sent) {
        exchange.response.flushToReply(reply, isHead)
        return true
      }
      const outcome = await runSingleHandler(handler, exchange)
      if (outcome === 'sent' || exchange.response.sent) {
        exchange.response.flushToReply(reply, isHead)
        return true
      }
    }
    return false
  } catch (error) {
    sendSanitizedError(error, exchange.request, exchange.response)
    exchange.response.flushToReply(reply, isHead)
    return true
  }
}

type RouterOperation =
  | { kind: 'use'; handlers: MoleculeRequestHandler[] }
  | {
      kind: 'route'
      methods: HTTPMethods[]
      path: string
      handlers: MoleculeRequestHandler[]
    }
  | { kind: 'mount'; prefix: string; child: ResourceRouter }
  | { kind: 'plugin'; register: FastifyPluginAsync | FastifyPluginCallback }

/** Normalizes a Molecule route path for Fastify 5 (`find-my-way`). */
function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/'
  return path.startsWith('/') ? path : `/${path}`
}

/**
 * Creates a Fastify-backed router for framework-neutral Molecule middleware and resource handlers.
 * Routes and `router.use(...)` middlewares are compiled into native Fastify 5 routes and hooks
 * when mounted on a Fastify server.
 * @param options - Optional client IP resolver.
 * @returns A {@link ResourceRouter} ready for Molecule route registration.
 */
export function createResourceRouter(
  options: Pick<CreateServerOptions, 'clientAddress'> = {},
): ResourceRouter {
  const operations: RouterOperation[] = []

  const on = (
    method: string | string[],
    path: string,
    ...handlers: MoleculeRequestHandler[]
  ): void => {
    const methods = (Array.isArray(method) ? method : [method]).map(
      (item) => item.toUpperCase() as HTTPMethods,
    )
    operations.push({
      kind: 'route',
      methods,
      path: normalizeRoutePath(path),
      handlers,
    })
  }

  const register: FastifyPluginAsync = async (instance: FastifyInstance) => {
    const activeMiddlewares: MoleculeRequestHandler[] = []

    for (const op of operations) {
      if (op.kind === 'use') {
        activeMiddlewares.push(...op.handlers)
        continue
      }
      if (op.kind === 'plugin') {
        await instance.register(op.register)
        continue
      }
      if (op.kind === 'mount') {
        const inherited = [...activeMiddlewares]
        const prefix = normalizeRoutePath(op.prefix)
        await instance.register(
          async (scoped) => {
            if (inherited.length > 0) {
              scoped.addHook('preHandler', async (request, reply) => {
                const exchange = exchangeFor(request, reply, options.clientAddress)
                const handled = await runMiddlewareChain(inherited, exchange, reply)
                if (handled) return reply
              })
            }
            await scoped.register(op.child.register)
          },
          prefix === '/' ? {} : { prefix },
        )
        continue
      }

      const chain = [...activeMiddlewares, ...op.handlers]
      instance.route({
        method: op.methods,
        url: op.path,
        handler: async (request, reply) => {
          const exchange = exchangeFor(request, reply, options.clientAddress)
          await runMiddlewareChain(chain, exchange, reply)
          if (exchange.response.sent) {
            exchange.response.flushToReply(reply, request.method === 'HEAD')
            return reply
          }
          return reply
        },
      })
    }
  }

  return {
    use: (...handlers) => {
      operations.push({ kind: 'use', handlers })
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
      operations.push({ kind: 'mount', prefix, child })
    },
    plugin: (pluginRegister) => {
      operations.push({ kind: 'plugin', register: pluginRegister })
    },
    register,
  }
}
