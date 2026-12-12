import type http from 'node:http'
import type https from 'node:https'

import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import type express from 'express'

import { logger } from '@molecule/api-logger'
import { bodyParser, hasBodyParser } from '@molecule/api-middleware-body-parser'
import { cookieParser, hasCookieParser } from '@molecule/api-middleware-cookie-parser'
import { cors, hasCors } from '@molecule/api-middleware-cors'
import {
  type ProcessLifecycleProvider,
  setProvider as setLifecycleProvider,
} from '@molecule/api-process-lifecycle'

import { MoleculeExceptionFilter } from './exception-filter.js'
import {
  createNestLifecycleProvider,
  installNestLifecycle,
  type NestLifecycleHandle,
} from './lifecycle.js'
import { MoleculeModule } from './module.js'
import { createResourceRouter, exchangeFor, runMiddlewareChain } from './router.js'
import type { CreateServerOptions, ServerCreatedHook } from './types.js'

const serverCreatedHooks: ServerCreatedHook[] = []

/**
 * Registers a hook invoked with NestJS's underlying `http.Server` / `https.Server`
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
 * to NestJS's underlying Node HTTP server when installed and bonded.
 * @param server - NestJS's underlying HTTP(S) server.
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
 * Bootstraps a NestJS application (`NestFactory.create`) configured for Molecule APIs:
 * - Wires `@molecule/api-process-lifecycle` before `options.setup()` so bonds can register readiness checks and shutdown hooks.
 * - Runs `options.setup()` and verifies body parser, cookie parser, and CORS bonds.
 * - Creates a NestJS DI container with global `MoleculeModule` (`MoleculeBondService`, `MOLECULE_BOND_REGISTRY`, `MOLECULE_LIFECYCLE_PROVIDER`, and optional bond tokens/modules/controllers).
 * - Applies conservative browser-security headers on every response (plus HSTS in production).
 * - Wires `/health`, `/health/live`, `/health/ready`, in-flight request draining, and SIGTERM/SIGINT graceful shutdown.
 * - Mounts CORS + cookie parsing globally (handling `OPTIONS` preflight cleanly with 204).
 * - Supports `beforeBodyParser` for raw-body webhook routes, then parses bounded JSON/URL-encoded bodies under `/api` while keeping multipart streams readable by route upload parsers.
 * - Installs global NestJS `MoleculeExceptionFilter` and sanitized terminal error handling with `@molecule/api-error-tracking`.
 * - Attaches bonded realtime providers (Socket.IO / WebSocket / SSE) and server-created hooks to NestJS's `http.Server` before listening.
 *
 * @param options - App setup, route mounting, NestJS DI modules/controllers, and server lifecycle options.
 * @returns The configured NestJS Express application (`app.listen(port, host)` or `app.get(...)`).
 */
export async function createServer(options: CreateServerOptions): Promise<NestExpressApplication> {
  let lifecycleProvider: ProcessLifecycleProvider | undefined
  if (!options.lifecycle?.disabled) {
    lifecycleProvider = options.lifecycle?.provider ?? createNestLifecycleProvider()
    setLifecycleProvider(lifecycleProvider)
  }

  await options.setup?.()

  if (!hasBodyParser() || !hasCookieParser() || !hasCors()) {
    throw new Error(
      'Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.',
    )
  }

  /** Root NestJS module importing MoleculeModule and application extensions. */
  class MoleculeRootModule {}
  Module({
    imports: [
      MoleculeModule.forRoot({
        lifecycle: lifecycleProvider,
        bonds: options.bonds,
        imports: options.imports,
        controllers: options.controllers,
        providers: options.providers,
      }),
    ],
  })(MoleculeRootModule)

  const app = await NestFactory.create<NestExpressApplication>(MoleculeRootModule, {
    bodyParser: false,
    logger: false,
    ...options.nestOptions,
  })

  const expressApp = app.getHttpAdapter().getInstance() as express.Express
  expressApp.disable('x-powered-by')
  if (options.trustProxy !== undefined) {
    expressApp.set('trust proxy', options.trustProxy)
  }

  // Global security headers + CORS + cookie parser run before lifecycle probes,
  // beforeBodyParser webhooks, Molecule /api routes, and native NestJS controllers.
  expressApp.use((req, res, next) => {
    const exchange = exchangeFor(req, res, options.clientAddress)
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

    void runMiddlewareChain([cors, cookieParser], exchange, res).then(
      (handled) => {
        if (handled) return
        // Mirror parsed cookies onto Express request so native NestJS controllers see them too.
        req.cookies = exchange.request.cookies
        req.signedCookies = exchange.request.signedCookies
        exchange.response.applyHeadersToExpress(res, true)
        next()
      },
      (error: unknown) => next(error),
    )
  })

  let lifecycle: NestLifecycleHandle | null = null
  if (!options.lifecycle?.disabled && lifecycleProvider) {
    lifecycle = installNestLifecycle(
      app,
      { ...options.lifecycle, provider: lifecycleProvider, wireProvider: false },
      options.production,
    )
  }

  if (options.beforeBodyParser) {
    await options.beforeBodyParser(app)
  }

  expressApp.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    })
  })

  const apiRouter = createResourceRouter({ clientAddress: options.clientAddress })
  const mounted = (await options.mount(apiRouter)) ?? apiRouter

  expressApp.use('/api', (req, res, next) => {
    const exchange = exchangeFor(req, res, options.clientAddress)
    void runMiddlewareChain([bodyParser], exchange, res).then(
      (handled) => {
        if (handled) return
        // Mirror parsed body onto Express request so native NestJS controllers under /api see it too.
        req.body = exchange.request.body
        if (exchange.request.rawBody !== undefined) {
          ;(req as { rawBody?: string }).rawBody = exchange.request.rawBody
        }
        next()
      },
      (error: unknown) => next(error),
    )
  })
  expressApp.use('/api', mounted.expressRouter)

  app.useGlobalFilters(new MoleculeExceptionFilter(options.clientAddress))

  await app.init()

  let serverHooksRan = false
  const originalListen = app.listen.bind(app) as (
    port: number | string,
    ...rest: unknown[]
  ) => Promise<http.Server>
  const originalClose = app.close.bind(app)

  const wrappedListen = (async (
    port: number | string,
    ...rest: unknown[]
  ): Promise<http.Server> => {
    if (!serverHooksRan) {
      serverHooksRan = true
      const server = app.getHttpServer() as http.Server | https.Server | undefined
      if (server) {
        server.keepAliveTimeout = 65_000
        server.headersTimeout = 66_000
        await runServerCreatedHooks(server)
        await attachBondedRealtime(server)
      }
    }
    const result = await originalListen(port, ...rest)
    lifecycle?.installSignals()
    lifecycle?.markReady()
    return result
  }) as NestExpressApplication['listen']

  const wrappedClose = async (): Promise<void> => {
    lifecycle?.uninstall()
    await originalClose()
  }

  // NestFactory.create returns a Proxy that wraps method lookups, so intercept `listen`
  // and `close` via an outer Proxy to guarantee lifecycle and realtime hooks always run.
  return new Proxy(app, {
    get(target, prop, receiver) {
      if (prop === 'listen') return wrappedListen
      if (prop === 'close') return wrappedClose
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
