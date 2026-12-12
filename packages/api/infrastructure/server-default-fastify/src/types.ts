import type http from 'node:http'
import type https from 'node:https'
import type { Readable } from 'node:stream'

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyPluginCallback,
  FastifyRequest,
  FastifyServerOptions,
} from 'fastify'

import type { ProcessLifecycleProvider } from '@molecule/api-process-lifecycle'
import type {
  MoleculeRequest,
  MoleculeRequestHandler,
  MoleculeRouter,
} from '@molecule/api-resource'

/** A Molecule request adapted from a Fastify 5 request with access to the raw Node stream. */
export interface FastifyAdaptedRequest extends MoleculeRequest {
  /** Underlying Fastify 5 request instance. */
  readonly fastifyRequest: FastifyRequest
  /** Underlying Node readable stream (Fastify `request.raw` or active payload stream). */
  raw: Readable & { complete?: boolean; readableEnded?: boolean }
  /** Original request URL including query string. */
  readonly url: string
  /** Alias for `url` matching Express conventions. */
  readonly originalUrl: string
  /** Request pathname without query string. */
  readonly path: string
  /** Server-side cookie signing secret installed by the cookie parser middleware. */
  secret?: string
}

/** Router that registers framework-neutral Molecule resource handlers on a Fastify 5 server. */
export interface ResourceRouter extends MoleculeRouter {
  /** Registers handlers for a PUT request. */
  put(path: string, ...handlers: MoleculeRequestHandler[]): void
  /** Registers handlers for a HEAD request. */
  head(path: string, ...handlers: MoleculeRequestHandler[]): void
  /** Registers handlers for an OPTIONS request. */
  options(path: string, ...handlers: MoleculeRequestHandler[]): void
  /** Attaches shared resource middleware to routes registered on this router. */
  use(...handlers: MoleculeRequestHandler[]): void
  /** Mounts a resource route for one or more HTTP methods. */
  on(method: string | string[], path: string, ...handlers: MoleculeRequestHandler[]): void
  /** Mounts a child `ResourceRouter` under a path prefix (e.g. `/tasks`). */
  route(prefix: string, child: ResourceRouter): void
  /** Registers a native Fastify plugin directly inside this router's encapsulated scope. */
  plugin(register: FastifyPluginAsync | FastifyPluginCallback): void
  /** Encapsulated Fastify 5 plugin that installs this router's middleware and routes. */
  readonly register: FastifyPluginAsync
}

/** Options for process-lifecycle wiring (`GET /health/live`, `/health/ready`, and graceful shutdown). */
export interface FastifyLifecycleOptions {
  /** Skip lifecycle routes, request tracking, and signal handlers. Defaults to `false`. */
  disabled?: boolean
  /** Custom lifecycle provider instance (defaults to a fresh Fastify lifecycle provider). */
  provider?: ProcessLifecycleProvider
  /** Maximum time in ms to wait for in-flight requests to finish draining. Defaults to `SHUTDOWN_TIMEOUT_MS` / 25 s. */
  drainTimeoutMs?: number
  /** Time in ms to keep listening after `/health/ready` flips to 503. Defaults to `SHUTDOWN_LB_FLIP_WAIT_MS` / 5 s in production, 0 otherwise. */
  flipWaitMs?: number
  /** Exit callback override (used in tests). Defaults to `process.exit`. */
  exit?: (code: number) => void
  /** OS signals that trigger graceful shutdown. Defaults to `['SIGTERM', 'SIGINT']`. */
  signals?: NodeJS.Signals[]
}

/** Hook invoked with Fastify's underlying Node HTTP(S) server right before it starts listening. */
export type ServerCreatedHook = (server: http.Server | https.Server) => void | Promise<void>

/** Options for constructing a Molecule Fastify 5 server. */
export interface CreateServerOptions {
  /** Wires bonds and runs migrations before route initialization. */
  setup?: () => void | Promise<void>
  /** Mounts application routes under `/api`. */
  mount(router: ResourceRouter): ResourceRouter | void | Promise<ResourceRouter | void>
  /** Enables production security headers (HSTS) and production shutdown defaults. */
  production?: boolean
  /** Fastify `trustProxy` setting for deriving `request.ip` behind a reverse proxy. */
  trustProxy?: FastifyServerOptions['trustProxy']
  /** Optional callback returning a trusted client IP address for rate limiting. */
  clientAddress?(request: FastifyRequest): string | undefined
  /** Installs native Fastify routes that need an unconsumed request stream (e.g. webhooks). */
  beforeBodyParser?(app: FastifyInstance): void | Promise<void>
  /** Additional Fastify 5 constructor options (merged with Molecule defaults). */
  fastifyOptions?: FastifyServerOptions
  /** Health/readiness probes and graceful shutdown options. */
  lifecycle?: FastifyLifecycleOptions
}
