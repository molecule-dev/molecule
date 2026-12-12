import type http from 'node:http'
import type https from 'node:https'
import { Readable } from 'node:stream'

import Fastify, { type FastifyInstance } from 'fastify'

import { logger } from '@molecule/api-logger'
import { bodyParser, hasBodyParser } from '@molecule/api-middleware-body-parser'
import { cookieParser, hasCookieParser } from '@molecule/api-middleware-cookie-parser'
import { cors, hasCors } from '@molecule/api-middleware-cors'

import { sendSanitizedError } from './error.js'
import { type FastifyLifecycleHandle, installFastifyLifecycle } from './lifecycle.js'
import { createResourceRouter, exchangeFor, runMiddlewareChain } from './router.js'
import type { CreateServerOptions, ServerCreatedHook } from './types.js'

const serverCreatedHooks: ServerCreatedHook[] = []

/**
 * Registers a hook invoked with Fastify's underlying `http.Server` / `https.Server`
 * right before the server starts listening (e.g. for Socket.IO or WebSocket attachment).
 * Hooks are drained once per server startup so repeated test boots never accumulate stale hooks.
 * @param hook - Callback receiving the Node HTTP(S) server.
 */
export function registerServerCreatedHook(hook: ServerCreatedHook): void {
  serverCreatedHooks.push(hook)
}

/** Runs and drains all registered server-created hooks. */
async function runServerCreatedHooks(server: http.Server | https.Server): Promise<void> {
  const hooks = serverCreatedHooks.splice(0)
  for (const hook of hooks) {
    await hook(server)
  }
}

interface RealtimeAttachModule {
  hasProvider(): boolean
  getProvider(): { attachHttpServer?: (server: http.Server | https.Server) => void }
}

/**
 * Attaches a bonded `@molecule/api-realtime` provider (SSE, WebSocket, or Socket.IO)
 * to Fastify's underlying Node HTTP server when installed and bonded.
 * @param server - Fastify's underlying HTTP(S) server.
 */
async function attachBondedRealtime(server: http.Server | https.Server): Promise<void> {
  const realtimePackage = '@molecule/api-realtime'
  let entry: string
  try {
    entry = import.meta.resolve(realtimePackage)
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_MODULE_NOT_FOUND' &&
      error.message.startsWith(`Cannot find package '${realtimePackage}' imported from `)
    ) {
      logger.debug('No realtime package installed; skipping realtime HTTP attachment.', { error })
      return
    }
    throw error
  }
  const realtime = (await import(entry)) as RealtimeAttachModule
  if (realtime.hasProvider()) {
    realtime.getProvider().attachHttpServer?.(server)
  }
}

/**
 * Builds a Fastify 5 application configured for Molecule APIs:
 * - Runs `options.setup()` and verifies body parser, cookie parser, and CORS bonds.
 * - Applies conservative browser-security headers on every response (plus HSTS in production).
 * - Wires `/health`, `/health/live`, `/health/ready`, in-flight request draining, and SIGTERM/SIGINT graceful shutdown.
 * - Mounts CORS + cookie parsing globally (handling `OPTIONS` preflight cleanly with 204).
 * - Supports `beforeBodyParser` for native raw-body webhook routes, then parses JSON/URL-encoded bodies under `/api` while keeping multipart streams readable by route upload parsers.
 * - Attaches bonded realtime providers (Socket.IO / WebSocket / SSE) and server-created hooks to Fastify's `http.Server` before listening.
 *
 * @param options - App setup, route mounting, and server lifecycle options.
 * @returns The configured Fastify 5 instance (`app.listen(...)` or `app.inject(...)`).
 */
export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    routerOptions: { ignoreTrailingSlash: true },
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...options.fastifyOptions,
  })

  let lifecycle: FastifyLifecycleHandle | null = null
  if (!options.lifecycle?.disabled) {
    lifecycle = installFastifyLifecycle(app, options.lifecycle, options.production)
  }

  await options.setup?.()

  if (!hasBodyParser() || !hasCookieParser() || !hasCors()) {
    throw new Error(
      'Wire the Fastify body parser, cookie parser, and CORS bonds before creating the server.',
    )
  }

  // Leave request streams unconsumed by Fastify's built-in parser so Molecule's bounded
  // body parser, raw webhook routes, and busboy multipart upload parsers own body reading.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (request, payload, done) => {
    if (payload instanceof Readable) {
      const existing = request.raw
      if (payload !== existing) {
        ;(request as { moleculePayload?: Readable }).moleculePayload = payload
      }
    }
    done(null, payload)
  })

  app.addHook('onRequest', async (request, reply) => {
    const exchange = exchangeFor(request, reply, options.clientAddress)
    exchange.response.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'X-XSS-Protection': '0',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "frame-ancestors 'none'",
    })
    if (options.production) {
      exchange.response.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains; preload',
      )
    }

    const handled = await runMiddlewareChain([cors, cookieParser], exchange, reply)
    if (handled) return reply
  })

  app.addHook('onSend', async (request, reply, payload) => {
    const exchange = exchangeFor(request, reply, options.clientAddress)
    if (!exchange.response.sent) {
      exchange.response.applyHeadersToReply(reply, true)
    }
    return payload
  })

  app.addHook('onResponse', async (request, reply) => {
    const exchange = exchangeFor(request, reply, options.clientAddress)
    exchange.response.emitFinish()
  })

  if (options.beforeBodyParser) {
    await app.register(async (scoped) => {
      await options.beforeBodyParser!(scoped)
    })
  }

  app.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }))

  const apiRouter = createResourceRouter({ clientAddress: options.clientAddress })
  const mounted = (await options.mount(apiRouter)) ?? apiRouter

  await app.register(
    async (apiScope) => {
      apiScope.addHook('preHandler', async (request, reply) => {
        const exchange = exchangeFor(request, reply, options.clientAddress)
        const payloadStream = (request as { moleculePayload?: Readable }).moleculePayload
        if (payloadStream) exchange.request.raw = payloadStream
        const handled = await runMiddlewareChain([bodyParser], exchange, reply)
        if (handled) return reply
      })
      await apiScope.register(mounted.register)
    },
    { prefix: '/api' },
  )

  app.setErrorHandler((error, request, reply) => {
    const exchange = exchangeFor(request, reply, options.clientAddress)
    sendSanitizedError(error, exchange.request, exchange.response)
    exchange.response.flushToReply(reply, request.method === 'HEAD')
  })

  app.setNotFoundHandler((request, reply) => {
    const exchange = exchangeFor(request, reply, options.clientAddress)
    exchange.response.status(404).send('404 Not Found')
    exchange.response.flushToReply(reply, request.method === 'HEAD')
  })

  let serverHooksRan = false
  app.addHook('onReady', async () => {
    if (serverHooksRan) return
    serverHooksRan = true
    const server = app.server
    if (server) {
      server.keepAliveTimeout = 65_000
      server.headersTimeout = 66_000
      await runServerCreatedHooks(server)
      await attachBondedRealtime(server)
    }
  })

  app.addHook('onListen', async () => {
    lifecycle?.installSignals()
    lifecycle?.markReady()
  })

  app.addHook('onClose', async () => {
    lifecycle?.uninstall()
  })

  return app
}
