import { type Context, Hono, type MiddlewareHandler } from 'hono'

import { captureException } from '@molecule/api-error-tracking'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeRequestHandler } from '@molecule/api-resource'

import { ResourceResponse } from './response.js'
import type { CreateServerOptions, ResourceRouter } from './types.js'

const exchanges = new WeakMap<Context, Exchange>()

interface Exchange {
  request: MoleculeRequest
  response: ResourceResponse
}

/** Collects query values with the default Express convention for repeated keys. */
function requestQuery(search: URLSearchParams): MoleculeRequest['query'] {
  const values: Record<string, string | string[]> = Object.create(null)
  for (const [name, value] of search) {
    const current = values[name]
    values[name] = current === undefined ? value : [current, value].flat()
  }
  return values
}

/** Creates the resource request and response for a native request. */
function makeExchange(
  context: Context,
  clientAddress?: CreateServerOptions['clientAddress'],
): Exchange {
  const fetchRequest = context.req.raw
  const headers = Object.assign(Object.create(null), Object.fromEntries(fetchRequest.headers))
  const controller = new AbortController()
  const close = (): void => controller.abort()
  const closeSignal = AbortSignal.any([fetchRequest.signal, controller.signal])

  let parsedParams: MoleculeRequest['params'] | undefined
  const request: MoleculeRequest = {
    get params(): MoleculeRequest['params'] {
      return parsedParams ?? context.req.param()
    },
    set params(value: MoleculeRequest['params']) {
      parsedParams = value
    },
    method: fetchRequest.method,
    fetchRequest,
    headers,
    body: undefined,
    query: requestQuery(new URL(fetchRequest.url).searchParams),
    ip: clientAddress?.(fetchRequest),
    on(event, listener) {
      if (event === 'close' || event === 'aborted') {
        closeSignal.addEventListener('abort', () => listener(), { once: true })
      }
    },
  }
  return { request, response: new ResourceResponse(request, close) }
}

/** Maps handler failures to the shared status and payload conventions. */
function sanitizedError(error: unknown, exchange: Exchange): Response {
  const { request, response } = exchange
  // Never send a credential written by a handler that failed before completion.
  // Earlier middleware also reads the shared headers after the handler returns.
  response.headers.delete('authorization')
  response.headers.delete('set-cookie')
  response.headers.delete('content-length')
  const headers = new Headers(response.headers)
  // The failed handler's content type must not replace the error's when middleware copies these.
  response.headers.delete('content-type')
  if (typeof error === 'string' && /^Unauthorized\.?$/.test(error)) {
    headers.set('content-type', 'text/html; charset=utf-8')
    return new Response(error, { status: 401, headers })
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode <= 599 &&
    Number.isInteger(error.statusCode) &&
    'errorKey' in error &&
    typeof error.errorKey === 'string'
  ) {
    const message =
      'message' in error && typeof error.message === 'string' ? error.message : 'Error'
    if (error.statusCode >= 500) logger.warn(message, { errorKey: error.errorKey })
    headers.set('content-type', 'application/json; charset=utf-8')
    return new Response(JSON.stringify({ error: message, errorKey: error.errorKey }), {
      status: error.statusCode,
      headers,
    })
  }
  // Errors can contain raw request data. Only record a fixed message and context.
  logger.error('An API request failed.')
  captureException(new Error('An API request failed.'), {
    tags: { source: 'hono' },
    request: { method: request.method, url: new URL(request.fetchRequest!.url).pathname },
  })
  headers.set('content-type', 'application/json; charset=utf-8')
  return new Response('{"error":"Internal Server Error"}', { status: 500, headers })
}

/**
 * Builds a Hono router for the existing Molecule middleware and resource handler contract.
 * @param options - Optional callback returning a client address from the trusted host.
 * @returns A router with resource and native Hono registration methods.
 */
export function createResourceRouter(
  options: Pick<CreateServerOptions, 'clientAddress'> = {},
): ResourceRouter {
  const app = new Hono({ strict: false })
  /** Shares the mutable resource exchange across all middleware and routes. */
  function exchangeFor(context: Context): Exchange {
    let exchange = exchanges.get(context)
    if (!exchange) {
      exchange = makeExchange(context, options.clientAddress)
      exchanges.set(context, exchange)
    }
    return exchange
  }

  /** Adapts the resource middleware lifecycle to Hono. */
  function adapt(handler: MoleculeRequestHandler): MiddlewareHandler {
    return async (context, next) => {
      const exchange = exchangeFor(context)
      try {
        let continued = false
        let failure: unknown
        await handler(exchange.request, exchange.response, (error) => {
          continued = true
          failure = error
        })
        if (failure !== undefined && failure !== null) throw failure
        if (exchange.response.sent)
          return await exchange.response.toResponse(context.req.method === 'HEAD')
        if (continued) {
          await next()
          if (!exchange.response.sent) {
            for (const [name, value] of exchange.response.headers) context.header(name, value)
          }
        }
      } catch (error) {
        return sanitizedError(error, exchange)
      }
    }
  }

  /** Registers the adapted handler chain on a native route. */
  function on(method: string, path: string, ...handlers: MoleculeRequestHandler[]): void {
    app.on([method], [path], ...handlers.map(adapt))
  }

  app.onError((error, context) => sanitizedError(error, exchangeFor(context)))
  app.notFound((context) => {
    const { response } = exchangeFor(context)
    response.status(404).send('404 Not Found')
    return response.toResponse(context.req.method === 'HEAD')
  })

  return {
    app,
    use: (...handlers) => {
      app.use('*', ...handlers.map(adapt))
    },
    on,
    get: (path, ...handlers) => on('GET', path, ...handlers),
    post: (path, ...handlers) => on('POST', path, ...handlers),
    put: (path, ...handlers) => on('PUT', path, ...handlers),
    patch: (path, ...handlers) => on('PATCH', path, ...handlers),
    delete: (path, ...handlers) => on('DELETE', path, ...handlers),
  }
}
