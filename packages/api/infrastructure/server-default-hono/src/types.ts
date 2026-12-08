import type { Hono } from 'hono'

import type { MoleculeRequestHandler, MoleculeRouter } from '@molecule/api-resource'

/** Fetch router that accepts framework-neutral Molecule resource handlers. */
export interface ResourceRouter extends MoleculeRouter {
  /** Hono router for mounting native Fetch routes alongside resource handlers. */
  readonly app: Hono
  /** Registers handlers for a PUT request. */
  put(path: string, ...handlers: MoleculeRequestHandler[]): void
  /** Attaches shared resource middleware to every route on this router. */
  use(...handlers: MoleculeRequestHandler[]): void
  /** Mounts a resource route for an HTTP method not covered by the shortcuts. */
  on(method: string, path: string, ...handlers: MoleculeRequestHandler[]): void
}

/** Options for constructing a Molecule Hono server. */
export interface CreateServerOptions {
  /** Creates database tables and bonds providers before route initialization. */
  setup?: () => void | Promise<void>
  /** Installs application routes under /api. */
  mount(router: ResourceRouter): ResourceRouter | void | Promise<ResourceRouter | void>
  /** Enables production response headers. */
  production?: boolean
  /** Returns a trusted address supplied by the hosting runtime, when available. */
  clientAddress?(request: Request): string | undefined
  /** Installs host-specific routes requiring an unconsumed Fetch body. */
  beforeBodyParser?(app: Hono): void | Promise<void>
}
