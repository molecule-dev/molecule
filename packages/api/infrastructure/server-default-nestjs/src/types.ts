import type http from 'node:http'
import type https from 'node:https'
import type { Readable } from 'node:stream'

import type { ModuleMetadata, NestApplicationOptions } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import type express from 'express'

import type { ProcessLifecycleProvider } from '@molecule/api-process-lifecycle'
import type {
  MoleculeRequest,
  MoleculeRequestHandler,
  MoleculeRouter,
} from '@molecule/api-resource'

/** A Molecule request adapted from a NestJS Express request with access to the raw Node stream. */
export interface NestAdaptedRequest extends MoleculeRequest {
  /** Underlying Express request instance managed by NestJS. */
  readonly nestRequest: express.Request
  /** Underlying Node readable stream for bounded JSON, raw, and multipart body parsing. */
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

/** Router that registers framework-neutral Molecule resource handlers on a NestJS server. */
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
  /** Underlying Express router compiled for mounting on NestJS's HTTP adapter. */
  readonly expressRouter: express.Router
}

/** Describes a Molecule bond to expose directly as a NestJS DI provider token. */
export type MoleculeBondSpec =
  | string
  | {
      /** Bond category registered in `@molecule/api-bond` (e.g. `'database'`, `'email'`). */
      category: string
      /** Optional named provider key within the category (e.g. `'stripe'`). */
      name?: string
      /** When true, resolves to `undefined` instead of throwing when the bond is absent. */
      optional?: boolean
    }

/** Configuration for `MoleculeModule.forRoot(...)`. */
export interface MoleculeModuleOptions {
  /** Molecule bonds to register as injectable NestJS DI tokens via `moleculeBondToken()`. */
  bonds?: readonly MoleculeBondSpec[]
  /** Active process lifecycle provider exposed via `MOLECULE_LIFECYCLE_PROVIDER`. */
  lifecycle?: ProcessLifecycleProvider
  /** Additional NestJS modules to import into the root module. */
  imports?: ModuleMetadata['imports']
  /** Additional NestJS controllers to register in the root module. */
  controllers?: ModuleMetadata['controllers']
  /** Additional NestJS providers to register in the root module. */
  providers?: ModuleMetadata['providers']
  /** Additional NestJS exports to re-export from `MoleculeModule`. */
  exports?: ModuleMetadata['exports']
}

/** Options for process-lifecycle wiring (`GET /health/live`, `/health/ready`, and graceful shutdown). */
export interface NestLifecycleOptions {
  /** Skip lifecycle routes, request tracking, and signal handlers. Defaults to `false`. */
  disabled?: boolean
  /** Custom lifecycle provider instance (defaults to a fresh NestJS lifecycle provider). */
  provider?: ProcessLifecycleProvider
  /** Whether to bond `provider` via `@molecule/api-process-lifecycle`. Defaults to `true`. */
  wireProvider?: boolean
  /** Maximum time in ms to wait for in-flight requests to finish draining. Defaults to `SHUTDOWN_TIMEOUT_MS` / 25 s. */
  drainTimeoutMs?: number
  /** Time in ms to keep listening after `/health/ready` flips to 503. Defaults to `SHUTDOWN_LB_FLIP_WAIT_MS` / 5 s in production, 0 otherwise. */
  flipWaitMs?: number
  /** Exit callback override (used in tests). Defaults to `process.exit`. */
  exit?: (code: number) => void
  /** OS signals that trigger graceful shutdown. Defaults to `['SIGTERM', 'SIGINT']`. */
  signals?: NodeJS.Signals[]
}

/** Hook invoked with NestJS's underlying Node HTTP(S) server right before it starts listening. */
export type ServerCreatedHook = (server: http.Server | https.Server) => void | Promise<void>

/** Options for constructing a Molecule NestJS server. */
export interface CreateServerOptions {
  /** Wires bonds and runs migrations before route and module initialization. */
  setup?: () => void | Promise<void>
  /** Mounts application routes under `/api`. */
  mount(router: ResourceRouter): ResourceRouter | void | Promise<ResourceRouter | void>
  /** Enables production security headers (HSTS) and production shutdown defaults. */
  production?: boolean
  /** Express `trust proxy` setting for deriving `request.ip` behind a reverse proxy. */
  trustProxy?: boolean | number | string | string[] | ((ip: string, hopIndex: number) => boolean)
  /** Optional callback returning a trusted client IP address for rate limiting. */
  clientAddress?(request: express.Request): string | undefined
  /** Installs routes on NestJS's HTTP adapter that need an unconsumed request stream (e.g. webhooks). */
  beforeBodyParser?(app: NestExpressApplication): void | Promise<void>
  /** Additional `NestFactory.create` options (merged with Molecule defaults). */
  nestOptions?: NestApplicationOptions
  /** Health/readiness probes and graceful shutdown options. */
  lifecycle?: NestLifecycleOptions
  /** Molecule bonds exposed as NestJS DI tokens through `MoleculeModule`. */
  bonds?: readonly MoleculeBondSpec[]
  /** Additional NestJS modules imported alongside `MoleculeModule`. */
  imports?: ModuleMetadata['imports']
  /** Additional NestJS controllers registered in the application container. */
  controllers?: ModuleMetadata['controllers']
  /** Additional NestJS providers registered in the application container. */
  providers?: ModuleMetadata['providers']
}
