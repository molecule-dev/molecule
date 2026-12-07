/**
 * Framework-agnostic HTTP types for molecule.dev resource handlers.
 *
 * These are structural subtypes of Express types — Express objects satisfy them
 * without adapters. Allows resource handlers to be used with any HTTP framework
 * (Express, Fastify, Hono, etc.) by depending on these interfaces instead of Express directly.
 *
 * @module
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Framework-agnostic HTTP request interface. Structurally compatible with Express's
 * `Request` — Express objects satisfy this interface without adapters, but the type
 * doesn't depend on Express, allowing use with Fastify, Hono, or Lambda.
 *
 * `params` is `Record<string, any>` on purpose. Express 5 declares
 * `ParamsDictionary` as `{ [key: string]: string | string[] }` — a wildcard or a
 * repeated parameter yields an array — so `Record<string, string>` is NOT a
 * supertype of it, and every Express handler passing its own `Request` to a
 * function declared on this interface (`authorization.set(req, …)`) failed with
 * TS2345 and was told to cast. This is the same shape `body` and `query` already
 * use. A reader that needs one segment as a string checks it
 * (`typeof req.params.id === 'string'`) rather than trusting the annotation;
 * the packages that own the routes do exactly that where it matters (see
 * `@molecule/api-bonds-default-express`'s `getParamId`).
 */
export interface MoleculeRequest {
  /** Native Fetch request when this handler is running on a Fetch server. */
  fetchRequest?: Request
  /** Original request method when supplied by the server. */
  method?: string
  /** Raw UTF-8 bytes decoded without JSON parsing, when captured by middleware. */
  rawBody?: string
  /** Values verified by the cookie parser. Invalid signatures are stored as false. */
  signedCookies?: Record<string, unknown>
  body: any
  params: Record<string, any>
  query: Record<string, any>
  headers: Record<string, string | string[] | undefined>
  cookies?: Record<string, string>
  /**
   * Client IP address. Populated by Express (honoring `trust proxy`) and other
   * frameworks; optional because it isn't guaranteed in every adapter. Used for
   * IP-keyed rate limiting on auth endpoints.
   */
  ip?: string
  on?(event: string, listener: (...args: unknown[]) => void): void
}

/**
 * Framework-agnostic HTTP response interface. Structurally compatible with Express's
 * `Response` — includes `status()`, `json()`, `send()`, `set()`, cookie methods,
 * streaming (`write`), and `locals` for per-request data sharing.
 */
export interface MoleculeResponse {
  status(code: number): this
  json(body: unknown): void
  send(body: unknown): void
  end(chunk?: string | Uint8Array): void
  set(headers: Record<string, string>): void
  setHeader(name: string, value: string): void
  cookie(name: string, value: string, options?: Record<string, unknown>): void
  /** Clear a cookie on adapters that support cookies. */
  clearCookie?(name: string, options?: Record<string, unknown>): void
  /** Remove an outgoing header when the adapter supports it. */
  removeHeader?(name: string): void
  write(chunk: string | Uint8Array): boolean
  flushHeaders?(): void
  locals: Record<string, any>
}

/**
 * Framework-agnostic next function. Call with no arguments to pass to the next
 * middleware, or with an error to trigger error-handling middleware.
 *
 * @param err - Optional error to forward to error-handling middleware.
 */
export type MoleculeNextFunction = (err?: unknown) => void

/**
 * Framework-agnostic middleware function signature matching Express's
 * `(req, res, next) => void` pattern.
 */
export type MoleculeRequestHandler = (
  req: MoleculeRequest,
  res: MoleculeResponse,
  next: MoleculeNextFunction,
) => void | Promise<void>

/** Shared subset of route registration used by the default resource route helpers. */
export interface MoleculeRouter {
  get(path: string, ...handlers: MoleculeRequestHandler[]): unknown
  post(path: string, ...handlers: MoleculeRequestHandler[]): unknown
  put(path: string, ...handlers: MoleculeRequestHandler[]): unknown
  patch(path: string, ...handlers: MoleculeRequestHandler[]): unknown
  delete(path: string, ...handlers: MoleculeRequestHandler[]): unknown
}
