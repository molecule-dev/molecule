import { appendFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import process from 'node:process'

import express from 'express'

import { captureException } from '@molecule/api-error-tracking'
import { logger } from '@molecule/api-logger'
import { bodyParser as bodyParserMiddleware } from '@molecule/api-middleware-body-parser'
import { cookieParser as cookieParserMiddleware } from '@molecule/api-middleware-cookie-parser'
import { cors as corsMiddleware } from '@molecule/api-middleware-cors'
import type { ProcessLifecycleProvider } from '@molecule/api-process-lifecycle'
import { setProvider as setLifecycleProvider } from '@molecule/api-process-lifecycle'
import type { ExpressLifecycleHandle } from '@molecule/api-process-lifecycle-express'
import {
  installExpressLifecycle,
  provider as sharedLifecycleProvider,
} from '@molecule/api-process-lifecycle-express'
import { buildConfigReport, logConfigReport } from '@molecule/api-secrets'

/** A deliberately-tagged molecule error mapped to a real HTTP status by the API. */
export interface TaggedError {
  /** HTTP status to return (e.g. 503 for a missing provider config). */
  statusCode: number
  /** Machine-readable key the app/IDE maps to a friendly message. */
  errorKey: string
  /** Human-readable message. */
  message: string
}

/**
 * Express `body-parser` client-error `type` strings mapped to safe HTTP client
 * statuses even when a route mounts `express.json()` directly without the
 * Molecule body-parser bond.
 */
const BODY_PARSER_CLIENT_ERRORS: Record<string, TaggedError> = {
  'entity.parse.failed': {
    statusCode: 400,
    errorKey: 'middleware.error.badRequest',
    message: 'Bad request.',
  },
  'request.aborted': {
    statusCode: 400,
    errorKey: 'middleware.error.badRequest',
    message: 'Bad request.',
  },
  'entity.too.large': {
    statusCode: 413,
    errorKey: 'middleware.error.payloadTooLarge',
    message: 'The request is too large.',
  },
  'encoding.unsupported': {
    statusCode: 415,
    errorKey: 'middleware.error.badRequest',
    message: 'Unsupported content encoding.',
  },
  'charset.unsupported': {
    statusCode: 415,
    errorKey: 'middleware.error.badRequest',
    message: 'Unsupported charset.',
  },
}

/**
 * Classify a thrown value for the API error middleware. Returns a {@link TaggedError}
 * ONLY for values deliberately tagged by molecule with BOTH a numeric `statusCode`
 * AND a string `errorKey` — e.g. a provider's config-missing throw (`statusCode: 503`,
 * `errorKey: 'config.notConfigured'`). These are expected, actionable conditions a
 * user must resolve (a missing `STRIPE_SECRET_KEY` is theirs to set, not a server bug),
 * so the middleware surfaces the real status + errorKey instead of an opaque 500 — the
 * app/IDE can then show "configure X to enable this feature".
 *
 * Requiring BOTH fields is deliberate: it keeps arbitrary library errors that merely
 * carry a `.statusCode` (e.g. an AWS SDK error) from being silently surfaced with a
 * status molecule never chose. Returns `null` for everything else (→ default 500 path).
 *
 * @param error - The thrown value caught by the error middleware.
 * @returns The classified tagged error, or `null` if it isn't a molecule-tagged error.
 */
export function classifyTaggedError(error: unknown): TaggedError | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
    typeof (error as { errorKey?: unknown }).errorKey === 'string'
  ) {
    const e = error as { statusCode: number; errorKey: string; message?: unknown }
    return {
      statusCode: e.statusCode,
      errorKey: e.errorKey,
      message: typeof e.message === 'string' ? e.message : 'Error',
    }
  }
  if (typeof error === 'object' && error !== null) {
    const type = (error as { type?: unknown }).type
    if (typeof type === 'string' && Object.hasOwn(BODY_PARSER_CLIENT_ERRORS, type)) {
      return BODY_PARSER_CLIENT_ERRORS[type]
    }
  }
  return null
}

/**
 * Terminal Express error middleware for the canonical molecule fleet server.
 *
 * Resolves a thrown value to exactly one of three sanitized responses and NEVER
 * delegates to Express's built-in `finalhandler`:
 *
 * 1. Bare-string `Unauthorized` / `Unauthorized.` → `401` with the string body
 *    (so authSelf-style middleware routes to 401 instead of a 500 page).
 * 2. A deliberately-tagged molecule error ({@link classifyTaggedError}) → its real
 *    `statusCode` + `{ error, errorKey }` JSON (expected, user-actionable config
 *    conditions, e.g. a missing `STRIPE_SECRET_KEY` → 503 `config.notConfigured`).
 * 3. EVERYTHING else (untagged library throws, null derefs, driver errors) → a
 *    generic `500 { error: 'Internal Server Error' }`, logged server-side AND
 *    reported to the bonded error tracker (`@molecule/api-error-tracking`'s
 *    `captureException`, a documented no-op when no tracker is bonded).
 *
 * Only case 3 is captured: cases 1–2 (401s, tagged config-missing 503s, and any
 * other tagged 4xx/5xx) are expected, user-actionable conditions — not defects —
 * so reporting them would drown real faults in noise.
 *
 * Case 3 is the security-critical branch: it is safe-by-construction and does NOT
 * depend on `NODE_ENV`. Calling `next(error)` here would fall through to Express's
 * `finalhandler`, which embeds `err.stack` in the HTTP response body whenever
 * `app.get('env') !== 'production'` (the default when `NODE_ENV` is unset or
 * `development`), disclosing absolute server paths, module layout, dependency
 * versions, and query/data fragments. Returning the opaque 500 unconditionally
 * removes that leak for every flagship app regardless of how it is deployed.
 *
 * @param error - The thrown value caught by Express.
 * @param req - The request (used only as capture context for error tracking).
 * @param res - The response to write the sanitized error to.
 * @param _next - The next function (intentionally never called for untagged errors).
 */
export const errorMiddleware: express.ErrorRequestHandler = (error, req, res, _next) => {
  // Match both the bare `Unauthorized` string and the i18n-resolved
  // `Unauthorized.` (with trailing period from the resource locale
  // bond) so authSelf-style middleware reliably routes to 401 instead
  // of the default Express 500 error page.
  if (typeof error === 'string' && /^Unauthorized\.?$/.test(error)) {
    if (!res.headersSent) {
      res.status(401)
      res.send(error)
    }
    return
  }
  // Deliberately-tagged molecule errors (e.g. a provider config-missing throw:
  // 503 + 'config.notConfigured') are expected, user-actionable conditions — not
  // internal bugs. Surface the real status + errorKey so the app/IDE can render a
  // clean "configure X to enable this feature" instead of an opaque 500.
  const tagged = classifyTaggedError(error)
  if (tagged) {
    // 5xx here means a dependency/config isn't ready, not a server fault — warn,
    // don't error (an error-level log would falsely read as an app defect).
    if (tagged.statusCode >= 500) {
      logger.warn(tagged.message, { errorKey: tagged.errorKey })
    }
    if (!res.headersSent) {
      res.status(tagged.statusCode).json({ error: tagged.message, errorKey: tagged.errorKey })
    }
    return
  }
  // Untagged error: a real internal fault. Log the full detail SERVER-SIDE only,
  // then respond with a generic 500. We deliberately do NOT call `next(error)` —
  // that would hand control to Express's finalhandler, which leaks `err.stack`
  // into the response body unless NODE_ENV is exactly 'production'. Safe-by-
  // construction: no stack, no paths, no NODE_ENV dependency.
  logger.error(error)
  // Report the genuine unexpected error to the bonded error tracker. A no-op
  // when no tracker is bonded, and never throws — safe inside this terminal
  // handler. The 401/tagged branches above are deliberately NOT captured.
  // Method/URL only: headers and bodies can carry credentials.
  captureException(error, {
    tags: { source: 'express' },
    request: { method: req.method, url: req.originalUrl },
  })
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal Server Error' })
  }
}

/** Options for `createServerFactory`. */
export interface CreateServerOptions {
  /** App-specific bond wiring (resolves secrets + wires providers). */
  setupBonds: () => Promise<void>
  /** DB migration runner (typically the `createMigrator()`-bound function). */
  runMigrations: () => Promise<void>
  /**
   * Lazy router import. Loaded AFTER `setupBonds()` so bond-conditional
   * route maps see fully-registered providers at module-evaluation time.
   */
  getRouter: () => Promise<{ router: express.Router }>
  /**
   * Optional hook to mount middleware AFTER cors+cookieParser but
   * BEFORE the body parser, for a route that must read the raw body
   * of a JSON or URL-encoded request itself. Upload routes do not need
   * it: the body parser leaves multipart bodies unread, so a route
   * using `receiveUploads()` from `@molecule/api-uploads` works in the
   * resource router like any other route.
   */
  preBodyParser?: (app: express.Express) => Promise<void> | void
  /**
   * Optional hook called after `setupBonds()` but before the router
   * import. Use for additional one-shot setup (e.g. entitlements
   * tier-registry registration that runs after the bonds are wired).
   */
  postBondsSetup?: () => Promise<void> | void
  /**
   * Optional hook to mount middleware on `/api` BEFORE the canonical
   * `app.use('/api', router)` mount. Use for app-specific authed
   * content handlers (`/api`-prefixed) that need to run before the
   * resource router.
   */
  preApiRouter?: (app: express.Express) => Promise<void> | void
  /**
   * Process-lifecycle tuning. Omitted, the canonical defaults apply: health
   * routes at `/health/live` and `/health/ready`, a 25 s drain bound
   * (`SHUTDOWN_TIMEOUT_MS`), a 5 s load-balancer flip wait in production
   * (`SHUTDOWN_LB_FLIP_WAIT_MS`), and SIGTERM/SIGINT handlers that exit 0.
   * Set `{ disabled: true }` to keep a legacy process with no lifecycle
   * wiring (health routes and signal handlers are not installed).
   */
  lifecycle?: ServerLifecycleOptions
}

/**
 * Options for the process-lifecycle wiring inside {@link createServerFactory}.
 */
export interface ServerLifecycleOptions {
  /** Skip the lifecycle wiring entirely. Defaults to `false`. */
  disabled?: boolean
  /** Maximum time to drain in-flight requests. Defaults to `SHUTDOWN_TIMEOUT_MS` / 25 s. */
  drainTimeoutMs?: number
  /** Time to keep listening after draining starts. Defaults to `SHUTDOWN_LB_FLIP_WAIT_MS` / 5 s in production. */
  flipWaitMs?: number
  /** Exit function override (tests). Defaults to `process.exit`. */
  exit?: (code: number) => void
  /** Signals to handle. Defaults to `['SIGTERM', 'SIGINT']`. */
  signals?: NodeJS.Signals[]
}

/**
 * The lifecycle handle of the most recently created server in this process.
 * Repeated `create()` calls (tests, embedded servers) replace it so signal
 * handlers never stack.
 */
let activeLifecycle: ExpressLifecycleHandle | null = null

/**
 * Generic server-lifecycle hooks invoked with the real HTTP(S) server once it
 * has been created in `createServerFactory`, before it starts listening. Lets a
 * bond that must bind to the HTTP server itself — e.g. a Socket.IO realtime
 * provider sharing the API's port at `/socket.io/` — attach at the right moment,
 * without the factory hardcoding any specific bond. Drained (run once then
 * cleared) per `create()` so repeat calls (tests) don't accumulate stale hooks.
 */
const serverCreatedHooks: Array<(server: http.Server | https.Server) => void | Promise<void>> = []

/**
 * Register a hook to run with the HTTP(S) server right before it listens.
 * Typically called from a bond's setup (e.g. `setupRealtimeSocketio`) during
 * `setupBonds()`, which runs earlier in `create()` than server construction.
 *
 * @param hook - Receives the real `http.Server`/`https.Server`.
 */
export function registerServerCreatedHook(
  hook: (server: http.Server | https.Server) => void | Promise<void>,
): void {
  serverCreatedHooks.push(hook)
}

/**
 * Run and drain all registered server-created hooks.
 *
 * @param server - The HTTP(S) server to hand to each hook.
 */
async function runServerCreatedHooks(server: http.Server | https.Server): Promise<void> {
  const hooks = serverCreatedHooks.splice(0)
  for (const hook of hooks) await hook(server)
}

/** The part of `@molecule/api-realtime` the server uses to attach a bonded provider. */
interface RealtimeAttachModule {
  hasProvider(): boolean
  getProvider(): { attachHttpServer?: (server: http.Server | https.Server) => void }
}

/**
 * Attach the bonded realtime provider, if any, to the API's HTTP(S) server.
 *
 * A provider created with `createProvider({ deferAttach: true })` (the SSE, ws and
 * Socket.IO bonds) binds no port of its own and waits for this call, so realtime
 * shares the API port. Bond setup therefore needs no server-specific hook: bond the
 * provider and the server attaches it. The providers ignore a second attach, so a
 * hook registered with {@link registerServerCreatedHook} that already attached it is
 * harmless. This checks the bond once during startup. A provider bonded later
 * needs its own attachment. Resolve the optional package separately so errors
 * while loading an installed module fail startup.
 *
 * @param server - The server the API is about to listen on.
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
      logger.debug('No realtime package installed; no realtime provider to attach.', { error })
      return
    }
    throw error
  }
  const realtime = (await import(entry)) as RealtimeAttachModule
  if (realtime.hasProvider()) realtime.getProvider().attachHttpServer?.(server)
}

/**
 * Global browser-security headers applied to EVERY response (mounted before the
 * routers in `createServerFactory`, mirroring the molecule.dev platform server).
 *
 * Defaults are conservative and framework-agnostic — no app-specific CSP source
 * lists, just the clickjacking / MIME-sniffing / referrer baseline a JSON API
 * should always ship:
 *
 * - `X-Content-Type-Options: nosniff` — stop MIME-type sniffing.
 * - `X-Frame-Options: DENY` + `Content-Security-Policy: frame-ancestors 'none'`
 *   — anti-clickjacking. A generated app that intends to be embedded (iframe)
 *   can override these in its own middleware.
 * - `X-XSS-Protection: 0` — disable the legacy, buggy XSS auditor (modern
 *   correct value; CSP is the real defense).
 * - `Referrer-Policy: strict-origin-when-cross-origin` — don't leak full URLs
 *   cross-origin.
 * - `Strict-Transport-Security` — production only (mirrors the platform server's
 *   `NODE_ENV` check) so local plain-HTTP dev isn't force-upgraded to HTTPS.
 *
 * @param _req - The request (unused).
 * @param res - The response to set headers on.
 * @param next - Express next.
 */
export const securityHeadersMiddleware: express.RequestHandler = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '0')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload')
  }
  next()
}

let processHandlersRegistered = false

/** The slice of the optional `pem` package used for self-signed dev certs. */
interface PemModule {
  createCertificate(
    options: { days: number; selfSigned: boolean },
    callback: (error: Error | null, keys: { serviceKey: string; certificate: string }) => void,
  ): void
}

/**
 * Load the optional `pem` dependency (CommonJS) from this ES module.
 *
 * @returns The `pem` module.
 * @throws {Error} With an install hint when `pem` is not installed.
 */
function loadPem(): PemModule {
  try {
    return createRequire(import.meta.url)('pem') as PemModule
  } catch (error) {
    throw new Error(
      'HTTPS mode needs the optional dependency `pem` to create a self-signed certificate. Install it with `npm install pem`, or unset HTTPS.',
      { cause: error },
    )
  }
}

/**
 * Returns an Express server-creation function bound to the given
 * setupBonds / runMigrations / router loaders. The returned `create`
 * builds the canonical molecule fleet server:
 *
 * - Migrations run first, then bonds, then router import.
 * - Global browser-security headers ({@link securityHeadersMiddleware})
 *   applied before any router (anti-clickjacking + nosniff + referrer baseline).
 * - `bodyParser` / `cookieParser` / `cors` middleware applied.
 * - Router mounted at `/api`.
 * - `/health` endpoint with `{ status: 'ok', timestamp }`.
 * - Bare-string `Unauthorized` / `Unauthorized.` errors normalized to 401.
 * - HTTPS in dev if `process.env.HTTPS` is set, using self-signed
 *   certs from optional dependency `pem`.
 * - Fatal errors observed with `uncaughtExceptionMonitor` on first call
 *   (idempotent across multiple `create()` invocations). Node retains its nonzero
 *   exit, and the IDE receives the stack in `/workspace/.api-errors.log`.
 */
export function createServerFactory(
  opts: CreateServerOptions,
): (port?: number) => Promise<express.Express | https.Server> {
  return async (
    port: number = Number(process.env.PORT) || 4000,
  ): Promise<express.Express | https.Server> => {
    if (!processHandlersRegistered) {
      processHandlersRegistered = true
      // Genuine unexpected errors — log AND report to the bonded error tracker
      // (captureException no-ops when no tracker is bonded and never throws).
      // Observing must not consume Node's fatal event: an unhandledRejection or
      // uncaughtException listener that only logs leaves failed boots exiting 0.
      process.on('uncaughtExceptionMonitor', (error, origin) => {
        try {
          appendFileSync(
            '/workspace/.api-errors.log',
            `[${new Date().toISOString()}] ${origin}: ${error.stack || error.message}\n`,
          )
        } catch (_error) {
          // An unavailable IDE log must not replace the original fatal error.
        }
        logger.error(error)
        captureException(error, { tags: { source: origin } })
      })
    }

    // Bond the lifecycle provider BEFORE the app's own setup runs, so a bond's
    // setup (database, Redis, queue) can register readiness checks and shutdown
    // hooks at the moment it knows what it owns.
    const lifecycleOptions = opts.lifecycle
    let lifecycleProvider: ProcessLifecycleProvider | null = null
    if (!lifecycleOptions?.disabled) {
      activeLifecycle?.uninstall()
      activeLifecycle = null
      // The provider is the bond package's process-wide singleton, so a
      // generated `bonds/process-lifecycle-express.ts` (which calls
      // `setProvider(provider)` during setupBonds) wires the SAME instance the
      // health routes read and app code registers checks on.
      lifecycleProvider = sharedLifecycleProvider
      setLifecycleProvider(lifecycleProvider)
    }

    await opts.runMigrations()
    await opts.setupBonds()
    if (opts.postBondsSetup) await opts.postBondsSetup()

    // Import router after bonds are set up — handler maps are built at
    // module-evaluation time, so bond-conditional handlers need providers
    // registered first.
    const { router } = await opts.getRouter()

    const app = express()
    app.disable('x-powered-by')

    // Browser-security headers on every response — mounted before any router so
    // /api, /health and error responses all carry them (mirrors the platform
    // server). Anti-clickjacking + nosniff + referrer baseline; HSTS in prod only.
    app.use(securityHeadersMiddleware)

    // Process lifecycle: count every request (before any route), mount
    // GET /health/live + /health/ready, and carry the drain state. The signal
    // handlers are installed once the real HTTP server exists (below).
    let lifecycle: ExpressLifecycleHandle | null = null
    if (lifecycleProvider) {
      lifecycle = installExpressLifecycle({
        app,
        provider: lifecycleProvider,
        wireProvider: false,
        ...(lifecycleOptions ?? {}),
      })
      activeLifecycle = lifecycle
    }

    if (opts.preBodyParser) {
      // Custom-ordering path: mount cors+cookie before custom hooks
      // that must see a JSON or URL-encoded body before the body parser
      // reads it.
      app.use(corsMiddleware)
      app.use(cookieParserMiddleware)
      await opts.preBodyParser(app)
      app.use(bodyParserMiddleware)
    } else {
      // Canonical ordering — body/cookie/cors stacked in that order.
      app.use(bodyParserMiddleware)
      app.use(cookieParserMiddleware)
      app.use(corsMiddleware)
    }

    if (opts.preApiRouter) await opts.preApiRouter(app)

    app.use('/api', router)

    app.get('/health', (_req, res) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString() })
    })

    // Terminal sanitizing error handler — safe-by-construction. Untagged errors
    // get a generic 500 here and never reach Express's stack-leaking finalhandler.
    app.use(errorMiddleware)

    let server: express.Express | https.Server = app
    if (process.env.HTTPS) {
      // Self-signed cert for local HTTPS dev. `pem` is an optional dep.
      const pem = loadPem()
      server = await new Promise<https.Server>((resolve, reject) => {
        pem.createCertificate({ days: 1, selfSigned: true }, (error, keys) => {
          if (error) reject(error)
          else resolve(https.createServer({ key: keys.serviceKey, cert: keys.certificate }, app))
        })
      })
    }

    // The real HTTP(S) server that lifecycle-coupled bonds (e.g. a Socket.IO
    // realtime provider) must bind to. In HTTP mode `server` is the Express app,
    // whose underlying http.Server is otherwise created+discarded by
    // `app.listen()`; create it explicitly so server-created hooks attach to the
    // SAME server the API listens on (Socket.IO then serves `/socket.io/` on the
    // API port). Hooks run before `listen()` so the upgrade handler is ready.
    const httpServer: http.Server | https.Server = process.env.HTTPS
      ? (server as https.Server)
      : http.createServer(app)

    // Outlive every connection pool that sits in front of this server. Node's
    // default keepAliveTimeout is 5000 ms — exactly what Node's global http
    // agent (what a proxy's `http.request` uses with no agent given) keeps an
    // idle socket for. With both sides on the same 5 s timer, an idle
    // connection is closed by the server at the very moment a proxy reuses it,
    // and that one request is lost (measured against the platform front: a
    // dropped reuse answers it a fast ECONNRESET, which costs a retry). A
    // server-side timeout well above the client's makes the CLIENT always let
    // go first, so a reuse can never land on a socket the server is closing.
    // `headersTimeout` must stay greater than `keepAliveTimeout` (Node throws
    // on boot otherwise).
    httpServer.keepAliveTimeout = 65_000
    httpServer.headersTimeout = 66_000
    await runServerCreatedHooks(httpServer)
    await attachBondedRealtime(httpServer)
    // Signal handlers are installed before the listener starts: a SIGTERM that
    // arrives during boot must still drain rather than kill the process mid-boot.
    lifecycle?.attachServer(httpServer)
    httpServer.listen(port, () => {
      // The boot sequence is complete and the listener owns the port: from here
      // /health/ready answers 200 (unless a critical check fails).
      lifecycle?.markReady()
      logger.info(
        `Started ${process.env.NODE_ENV} ${process.env.HTTPS ? 'HTTPS' : 'HTTP'} server on port ${port}.`,
      )
      // Boot-time configuration report: bonds self-register their secret
      // definitions at import; log which are configured vs missing (each
      // missing REQUIRED key warns with its description + setup URL) so a
      // degraded integration is loud and actionable at startup — instead of
      // surfacing later as a lazy 503 on the first request that needs it.
      // Fire-and-forget: reporting must never delay or fail the boot.
      buildConfigReport()
        .then(logConfigReport)
        .catch((error: unknown) => {
          logger.debug('boot config report failed', { error })
        })
    })

    return server
  }
}
