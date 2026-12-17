/**
 * The three HTTP endpoints a Pusher app needs on its own server, served
 * straight from the API's HTTP server:
 *
 * - `POST {path}/auth` — channel authorization (Pusher clients POST
 *   `socket_id` + `channel_name`, form-encoded or JSON)
 * - `POST {path}/user-auth` — user sign-in (`pusher.signin()`)
 * - `POST {path}/webhook` — Pusher webhooks
 *
 * They are matched BEFORE the app's own request handler (Express, Fastify,
 * …), so the webhook body reaches the signature check byte-for-byte — a body
 * parser that already consumed and re-serialized it would break the HMAC.
 *
 * @module
 */

import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import type { Server as HttpsServer } from 'node:https'

import { getLogger } from '@molecule/api-bond'

import { PusherAuthDeniedError } from './errors.js'
import type { PusherAuthContext, PusherRealtimeConfig, PusherRealtimeProvider } from './types.js'

const logger = getLogger()

/** The largest request body an endpoint reads (1 MiB). */
const MAX_BODY_BYTES = 1_048_576

/** Which endpoint a request path addresses. */
type Endpoint = 'auth' | 'user-auth' | 'webhook'

/** A Node `request` listener. */
type RequestListener = (req: IncomingMessage, res: ServerResponse) => void

/** What an endpoint answers with. */
interface Reply {
  /** HTTP status. */
  status: number
  /** JSON response body. */
  body: unknown
}

/** The provider operations the endpoints call. */
type EndpointProvider = Pick<
  PusherRealtimeProvider,
  'authenticateChannel' | 'authenticateUser' | 'handleWebhook'
>

/**
 * The endpoint layer of one provider.
 */
export interface PusherHttpEndpoints {
  /**
   * Answers a request when its path is one of the endpoints.
   * @returns `true` when the request was taken, `false` when it belongs to another handler.
   */
  handle(req: IncomingMessage, res: ServerResponse): boolean

  /** Serves the endpoints on a server, ahead of its existing request handlers. */
  attach(server: HttpServer | HttpsServer): void

  /** Stops serving the endpoints and gives the server its original handlers back. */
  detach(): void
}

/**
 * Reads a request body up to {@link MAX_BODY_BYTES}.
 *
 * @param req - Incoming HTTP message.
 * @returns The body bytes, or `null` when the limit was exceeded.
 */
const readBody = (req: IncomingMessage): Promise<Buffer | null> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer | string) => {
      if (size > MAX_BODY_BYTES) return
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += bytes.length
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        resolve(null)
        return
      }
      chunks.push(bytes)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

/**
 * Parses an authorization request body: form-encoded (what Pusher's client
 * libraries send) or a JSON object.
 *
 * @param body - The raw body.
 * @param contentType - The request's `Content-Type`.
 * @returns The body's fields, or `undefined` when a JSON body is not an object.
 */
const parseParams = (body: Buffer, contentType: string): Record<string, unknown> | undefined => {
  const text = body.toString('utf8')
  if (!contentType.toLowerCase().includes('application/json')) {
    return Object.fromEntries(new URLSearchParams(text))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // Intentional: the caller answers 400 — the parse error adds nothing a
    // client that sent malformed JSON can act on.
    return undefined
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? Object.fromEntries(Object.entries(parsed))
    : undefined
}

/**
 * Turns a thrown value into an HTTP reply. An error tagged with `statusCode`
 * + `errorKey` (a denial, a rejected webhook, a missing secret) describes an
 * expected condition and is answered with its own status; anything else is
 * logged and answered with a bare 500.
 *
 * @param error - The thrown value.
 * @returns The reply to send.
 */
const errorReply = (error: unknown): Reply => {
  if (
    error instanceof Error &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    'errorKey' in error &&
    typeof error.errorKey === 'string'
  ) {
    return { status: error.statusCode, body: { error: error.message, errorKey: error.errorKey } }
  }
  logger.error('Realtime Pusher endpoint failed', { error })
  return { status: 500, body: { error: 'Internal error' } }
}

/**
 * Parses a request target. Node accepts targets the WHATWG URL parser
 * rejects (`GET //[ HTTP/1.1`), and the dispatcher sees every request on the
 * server, so a throw here would escape the `request` listener and crash the
 * process.
 *
 * @param target - `req.url` exactly as Node received it.
 * @returns The parsed URL, or `undefined` when the target is not a valid URL path.
 */
const parseRequestUrl = (target: string | undefined): URL | undefined => {
  try {
    return new URL(target ?? '/', 'http://localhost')
  } catch (_error) {
    // Intentional: such a target is never one of the endpoints; the app's own
    // handlers receive it and answer as they do for any malformed request.
    return undefined
  }
}

/**
 * Creates the endpoint layer for a provider.
 *
 * @param provider - The provider whose authorization and webhook operations the endpoints call.
 * @param config - The provider's configuration (`path`, `corsOrigin`, `getUserId`).
 * @returns The endpoint layer.
 */
export function createHttpEndpoints(
  provider: EndpointProvider,
  config: PusherRealtimeConfig,
): PusherHttpEndpoints {
  const basePath = (config.path ?? '/pusher').replace(/\/+$/, '')
  if (!basePath.startsWith('/')) {
    throw new TypeError(
      `Pusher endpoint path must start with "/" (got ${JSON.stringify(config.path)})`,
    )
  }
  const routes = new Map<string, Endpoint>([
    [`${basePath}/auth`, 'auth'],
    [`${basePath}/user-auth`, 'user-auth'],
    [`${basePath}/webhook`, 'webhook'],
  ])

  /** Set once the production wildcard-CORS warning has been logged. */
  let warnedWildcardCors = false
  /** Set once a sign-in without `getUserId` has been logged. */
  let warnedMissingGetUserId = false

  /**
   * Resolves `Access-Control-Allow-Origin` for the authorization endpoints,
   * mirroring the sibling realtime bonds: explicit `corsOrigin`, else `'*'`
   * outside production, else the app's own origin.
   *
   * @returns The allowed origin.
   */
  const resolveCorsOrigin = (): string => {
    if (config.corsOrigin !== undefined) return config.corsOrigin
    if (process.env.NODE_ENV !== 'production') return '*'
    const appOrigin = process.env.APP_ORIGIN ?? process.env.SITE_ORIGIN
    if (appOrigin) return appOrigin
    if (!warnedWildcardCors) {
      warnedWildcardCors = true
      logger.warn(
        'Realtime Pusher corsOrigin defaulted to "*" in production because neither corsOrigin, ' +
          'APP_ORIGIN, nor SITE_ORIGIN is set — the channel authorization endpoints are reachable ' +
          'cross-origin. Set corsOrigin explicitly, or APP_ORIGIN/SITE_ORIGIN, to close this.',
      )
    }
    return '*'
  }

  /**
   * Returns the CORS headers of an authorization response.
   * @returns The response headers.
   */
  const corsHeaders = (): Record<string, string> => {
    const origin = resolveCorsOrigin()
    return {
      'Access-Control-Allow-Origin': origin,
      ...(origin === '*' ? {} : { 'Access-Control-Allow-Credentials': 'true' }),
    }
  }

  /**
   * Answers `POST {path}/auth` and `POST {path}/user-auth`.
   *
   * @param endpoint - Which of the two endpoints was called.
   * @param req - The request.
   * @param url - The parsed request URL.
   * @param rawBody - The request body.
   * @returns The reply to send.
   */
  const serveAuthorization = async (
    endpoint: 'auth' | 'user-auth',
    req: IncomingMessage,
    url: URL,
    rawBody: Buffer,
  ): Promise<Reply> => {
    const params = parseParams(rawBody, req.headers['content-type'] ?? '')
    if (!params) return { status: 400, body: { error: 'Invalid request body' } }
    const socketId = params.socket_id
    if (typeof socketId !== 'string' || socketId.length === 0) {
      return { status: 400, body: { error: 'Missing socket_id' } }
    }

    // Handshake auth, as the sibling bonds define it: the query string and
    // every body field a client added, plus the Authorization header.
    const authEntries: Array<[string, unknown]> = [...url.searchParams]
    for (const entry of Object.entries(params)) {
      if (entry[0] !== 'socket_id' && entry[0] !== 'channel_name') authEntries.push(entry)
    }
    if (typeof req.headers.authorization === 'string') {
      authEntries.push(['authorization', req.headers.authorization])
    }
    const context: PusherAuthContext = {
      socketId,
      auth: Object.fromEntries(authEntries),
      headers: req.headers,
    }
    const userId = (await config.getUserId?.(context)) || undefined

    if (endpoint === 'auth') {
      const channelName = params.channel_name
      if (typeof channelName !== 'string' || channelName.length === 0) {
        return { status: 400, body: { error: 'Missing channel_name' } }
      }
      const body = await provider.authenticateChannel({
        socketId,
        channelName,
        auth: context.auth,
        headers: context.headers,
        ...(userId === undefined ? {} : { userId }),
      })
      return { status: 200, body }
    }

    if (userId === undefined) {
      if (!config.getUserId && !warnedMissingGetUserId) {
        warnedMissingGetUserId = true
        logger.warn(
          `Realtime Pusher refused a sign-in on ${basePath}/user-auth because no getUserId is configured. ` +
            'Pass createProvider({ getUserId }) to resolve the signed-in user from the request; ' +
            'until then disconnectUser() cannot terminate any connection.',
        )
      }
      throw new PusherAuthDeniedError('no signed-in user')
    }
    return { status: 200, body: await provider.authenticateUser({ socketId, userId }) }
  }

  /**
   * Answers a request to one of the endpoints.
   *
   * @param endpoint - The endpoint the path addresses.
   * @param req - The request.
   * @param res - The response.
   * @param url - The parsed request URL.
   */
  const serve = (endpoint: Endpoint, req: IncomingMessage, res: ServerResponse, url: URL): void => {
    // Webhooks come from Pusher's servers, never a browser: no CORS there.
    const cors = endpoint === 'webhook' ? {} : corsHeaders()

    if (req.method === 'OPTIONS' && endpoint !== 'webhook') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { ...cors, Allow: 'POST' })
      res.end()
      return
    }

    readBody(req)
      .then(async (rawBody): Promise<Reply> => {
        if (rawBody === null) return { status: 413, body: { error: 'Request body is too large' } }
        if (endpoint === 'webhook') {
          await provider.handleWebhook(rawBody, req.headers)
          return { status: 200, body: { ok: true } }
        }
        return serveAuthorization(endpoint, req, url, rawBody)
      })
      .catch(errorReply)
      .then((reply) => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(reply.status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...cors,
        })
        res.end(JSON.stringify(reply.body))
      })
      .catch((error: unknown) => {
        // Writing the reply failed (the client went away mid-response).
        logger.debug('Realtime Pusher endpoint could not write its reply', { error })
      })
  }

  /** The server the endpoints are attached to, if any. */
  let attachedServer: HttpServer | HttpsServer | undefined
  /** The single `request` listener installed on the attached server. */
  let dispatcher: RequestListener | undefined
  /** The listeners the dispatcher replaced, restored by `detach()`. */
  let displacedListeners: RequestListener[] = []

  const endpoints: PusherHttpEndpoints = {
    handle(req, res) {
      const url = parseRequestUrl(req.url)
      const endpoint = url === undefined ? undefined : routes.get(url.pathname)
      if (url === undefined || endpoint === undefined) return false
      serve(endpoint, req, res, url)
      return true
    },

    attach(server) {
      if (attachedServer) return
      attachedServer = server
      // Two independent `request` listeners would BOTH answer an endpoint
      // request (the app's router with a 404, then this one), and the second
      // `writeHead` throws ERR_HTTP_HEADERS_SENT. So install ONE dispatcher:
      // endpoint paths are answered here, everything else goes to the
      // listeners that were already there. Exactly one responder per request.
      displacedListeners = server.listeners('request') as RequestListener[]
      server.removeAllListeners('request')
      dispatcher = (req, res): void => {
        if (endpoints.handle(req, res)) return
        for (const listener of displacedListeners) listener.call(server, req, res)
      }
      server.on('request', dispatcher)
    },

    detach() {
      if (!attachedServer || !dispatcher) return
      attachedServer.removeListener('request', dispatcher)
      for (const listener of displacedListeners) attachedServer.on('request', listener)
      attachedServer = undefined
      dispatcher = undefined
      displacedListeners = []
    },
  }

  return endpoints
}
