/**
 * Real-HTTP integration test harness for molecule.dev API apps.
 *
 * Binds any Node `http.RequestListener` (Express, Fastify/Connect adapters, or
 * raw `http.createServer` handlers) to an ephemeral `127.0.0.1:0` loopback port
 * and exposes typed `get`/`post`/`put`/`patch`/`delete`/`request` helpers with
 * an automatic cookie jar for real-database, cookie-session HTTP tests.
 *
 * @module
 */

import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Options for {@link createTestApp}. */
export interface CreateTestAppOptions {
  /** Default headers merged onto every request (per-request headers win). */
  headers?: Record<string, string>
  /** Automatically store `Set-Cookie` headers and send `Cookie` on later requests. Defaults to `true`. */
  cookies?: boolean
}

/** Options for individual requests issued through a {@link TestApp}. */
export interface TestRequestOptions {
  /** Query parameters appended to the URL. */
  query?: Record<string, string | number | boolean | undefined>
  /** Additional headers merged onto this request. */
  headers?: Record<string, string>
  /**
   * Request body. Plain objects/arrays are JSON-serialized with
   * `Content-Type: application/json` unless a `Content-Type` header is already set.
   * `string`, `Buffer`, `Uint8Array`, `URLSearchParams`, and `FormData` are sent directly.
   */
  body?: unknown
  /** Override redirect handling (defaults to `'manual'` so tests inspect 3xx responses directly). */
  redirect?: 'follow' | 'manual' | 'error'
}

/** Normalized HTTP response returned by {@link TestApp} methods. */
export interface TestResponse<T = unknown> {
  /** HTTP status code. */
  status: number
  /** Whether `status` is in the 2xx range. */
  ok: boolean
  /** Response headers. */
  headers: Headers
  /** Raw response body as UTF-8 text. */
  text: string
  /**
   * Parsed JSON body when `Content-Type` is JSON and the response parses as JSON;
   * otherwise `undefined` at runtime (typed as `T` for backwards compatibility with
   * existing callers). Prefer {@link TestResponse.expectJson} or {@link expectJsonResponse}
   * to assert expected status and guarantee a defined, non-null JSON payload.
   */
  body: T
  /** Raw `Set-Cookie` header values returned on this response. */
  setCookies: string[]
  /**
   * Assert that this response matches `expectedStatus` (an exact HTTP status code, or
   * any 2xx status when omitted) and carries a defined, non-null parsed JSON body, then
   * return that body narrowed to `NonNullable<T>`.
   *
   * Throws a descriptive `Error` naming the expected/actual status, content-type, and a
   * raw response snippet when the status mismatches or the body is empty, non-JSON,
   * malformed JSON, or JSON `null`.
   */
  expectJson(expectedStatus?: number): NonNullable<T>
  /**
   * Assert that this response matches `expectedStatus` (or any 2xx status when omitted),
   * carries a defined, non-null parsed JSON body, and satisfies the runtime type `guard`,
   * then return the validated `R` payload.
   */
  expectJson<R>(expectedStatus: number | undefined, guard: (value: unknown) => value is R): R
}

/** Structural HTTP response shape accepted by {@link expectJsonResponse}. */
export type TestResponseLike<T = unknown> = Pick<
  TestResponse<T>,
  'status' | 'ok' | 'headers' | 'text' | 'body'
>

/**
 * Formats a compact, single-line preview of raw HTTP response text for error messages.
 *
 * @param text - Raw UTF-8 response text.
 * @returns Normalized snippet capped at 200 characters, or `"(empty)"`.
 */
function summarizeResponseText(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return '(empty)'
  return compact.length > 200 ? `${compact.slice(0, 200)}...` : compact
}

/**
 * Assert that a {@link TestResponse} matches `expectedStatus` (an exact HTTP status code,
 * or any 2xx status when omitted) and contains a defined, non-null parsed JSON body, then
 * return that body narrowed to `NonNullable<T>` (or `R` when a runtime type guard is passed).
 *
 * Rejects unexpected statuses, empty bodies (e.g. 204), non-JSON responses, invalid JSON,
 * and JSON `null` with a descriptive `Error` so tests never fall back to vacuous optional
 * chaining (`res.body?.slug`).
 *
 * @param response - HTTP response returned by {@link TestHttpClient} or a compatible structure.
 * @param expectedStatus - Exact expected HTTP status code (e.g. `200`, `201`, `400`), or `undefined` to require 2xx (`response.ok`).
 * @param guard - Optional runtime type guard validating the parsed JSON value.
 * @returns The verified non-null JSON response body.
 */
export function expectJsonResponse<T>(
  response: TestResponseLike<T>,
  expectedStatus?: number,
): NonNullable<T>
export function expectJsonResponse<R>(
  response: TestResponseLike<unknown>,
  expectedStatus: number | undefined,
  guard: (value: unknown) => value is R,
): R
export function expectJsonResponse(
  response: TestResponseLike<unknown>,
  expectedStatus?: number,
  guard?: (value: unknown) => boolean,
): unknown {
  const contentType = response.headers.get('content-type') ?? ''
  const preview = summarizeResponseText(response.text)

  if (expectedStatus !== undefined) {
    if (response.status !== expectedStatus) {
      throw new Error(
        `Expected HTTP ${expectedStatus}, received ${response.status} (content-type: "${contentType || '(none)'}", body: ${preview})`,
      )
    }
  } else if (!response.ok) {
    throw new Error(
      `Expected 2xx HTTP status, received ${response.status} (content-type: "${contentType || '(none)'}", body: ${preview})`,
    )
  }

  if (response.body === undefined || response.body === null) {
    const reason =
      response.body === null
        ? 'received JSON null'
        : response.text.length === 0
          ? 'received empty body'
          : !contentType.includes('application/json') && !contentType.includes('+json')
            ? `received non-JSON content-type "${contentType || '(none)'}"`
            : 'received invalid JSON'
    throw new Error(
      `Expected a non-null JSON response body (status ${response.status}, ${reason}, body: ${preview})`,
    )
  }

  if (guard && !guard(response.body)) {
    throw new Error(
      `Response JSON body failed type guard validation (status ${response.status}, body: ${preview})`,
    )
  }

  return response.body
}

/** HTTP client bound to a running {@link TestApp} with its own cookie jar and default headers. */
export interface TestHttpClient {
  /** Base URL including ephemeral port, e.g. `http://127.0.0.1:43210`. */
  readonly baseUrl: string
  /** Send an HTTP request with an explicit method. */
  request<T = unknown>(
    method: string,
    path: string,
    options?: TestRequestOptions,
  ): Promise<TestResponse<T>>
  /** Send a `GET` request. */
  get<T = unknown>(path: string, options?: TestRequestOptions): Promise<TestResponse<T>>
  /** Send a `POST` request. */
  post<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<TestRequestOptions, 'body'>,
  ): Promise<TestResponse<T>>
  /** Send a `PUT` request. */
  put<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<TestRequestOptions, 'body'>,
  ): Promise<TestResponse<T>>
  /** Send a `PATCH` request. */
  patch<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<TestRequestOptions, 'body'>,
  ): Promise<TestResponse<T>>
  /** Send a `DELETE` request. */
  delete<T = unknown>(path: string, options?: TestRequestOptions): Promise<TestResponse<T>>
  /** Current cookie jar entries (`name -> value`). */
  getCookies(): Record<string, string>
  /** Clear all stored cookies in the jar. */
  clearCookies(): void
}

/** Live loopback HTTP test client bound to an app or Node request listener. */
export interface TestApp extends TestHttpClient {
  /** Underlying Node HTTP server. */
  readonly server: Server
  /**
   * Create an independent HTTP client sharing the same running server but with
   * its own isolated cookie jar and optional default headers (useful for
   * multi-user authorization tests against one server instance).
   */
  createClient(options?: CreateTestAppOptions): TestHttpClient
  /** Close the ephemeral HTTP server. */
  close(): Promise<void>
}

type AppLike = RequestListener | Server | ((req: IncomingMessage, res: ServerResponse) => unknown)

const isHttpServer = (value: AppLike): value is Server =>
  typeof value === 'object' && value !== null && typeof (value as Server).listen === 'function'

/**
 * Parses `Set-Cookie` header strings and updates an in-memory `name -> value` jar,
 * removing cookies expired via `Max-Age=0` or empty value + past `Expires`.
 *
 * @param jar - Mutable cookie map.
 * @param setCookies - Raw `Set-Cookie` header strings.
 */
function applySetCookies(jar: Map<string, string>, setCookies: readonly string[]): void {
  for (const header of setCookies) {
    const parts = header.split(';').map((part) => part.trim())
    const [pair, ...attrs] = parts
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    let expired = false
    for (const attr of attrs) {
      const [k, v] = attr.split('=')
      const key = k.trim().toLowerCase()
      if (key === 'max-age' && v !== undefined && Number(v.trim()) <= 0) {
        expired = true
      } else if (key === 'expires' && v !== undefined) {
        const ts = Date.parse(v.trim())
        if (Number.isFinite(ts) && ts <= Date.now()) expired = true
      }
    }
    if (expired) {
      jar.delete(name)
    } else {
      jar.set(name, value)
    }
  }
}

/**
 * Starts an Express app, Connect handler, or Node `RequestListener` on an
 * ephemeral `127.0.0.1:0` loopback port and returns a typed HTTP client with
 * automatic cookie persistence for integration tests.
 *
 * @param appOrServer - Express app, Node `(req, res)` listener, or existing `http.Server`.
 * @param options - Default headers and cookie jar settings.
 * @returns A running {@link TestApp}; call `await app.close()` in `afterEach`/`afterAll`.
 */
export async function createTestApp(
  appOrServer: AppLike,
  options: CreateTestAppOptions = {},
): Promise<TestApp> {
  const trackCookies = options.cookies ?? true
  const defaultHeaders = options.headers ?? {}

  const ownsServer = !isHttpServer(appOrServer)
  const server = isHttpServer(appOrServer)
    ? appOrServer
    : createServer((req, res) => {
        void (appOrServer as (req: IncomingMessage, res: ServerResponse) => unknown)(req, res)
      })

  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
  }

  const address = server.address() as AddressInfo | null
  if (!address || typeof address === 'string') {
    if (ownsServer) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    throw new Error('@molecule/api-testing/http: failed to resolve bound loopback address')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  const makeClient = (clientOptions: CreateTestAppOptions): TestHttpClient => {
    const track = clientOptions.cookies ?? true
    const headersBase = clientOptions.headers ?? {}
    const jar = new Map<string, string>()

    const request = async <T = unknown>(
      method: string,
      path: string,
      reqOptions: TestRequestOptions = {},
    ): Promise<TestResponse<T>> => {
      const url = new URL(
        path.startsWith('http') ? path : `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`,
      )
      if (reqOptions.query) {
        for (const [key, value] of Object.entries(reqOptions.query)) {
          if (value !== undefined) url.searchParams.set(key, String(value))
        }
      }

      const headers = new Headers(headersBase)
      if (reqOptions.headers) {
        for (const [key, value] of Object.entries(reqOptions.headers)) {
          headers.set(key, value)
        }
      }
      if (track && jar.size > 0 && !headers.has('cookie')) {
        const serialized = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
        headers.set('cookie', serialized)
      }

      let payload: BodyInit | undefined
      if (reqOptions.body !== undefined) {
        if (
          typeof reqOptions.body === 'string' ||
          reqOptions.body instanceof URLSearchParams ||
          reqOptions.body instanceof FormData ||
          reqOptions.body instanceof Uint8Array
        ) {
          payload = reqOptions.body as BodyInit
        } else {
          if (!headers.has('content-type')) {
            headers.set('content-type', 'application/json')
          }
          payload = JSON.stringify(reqOptions.body)
        }
      }

      const res = await fetch(url, {
        method: method.toUpperCase(),
        headers,
        body: payload,
        redirect: reqOptions.redirect ?? 'manual',
      })

      const setCookies =
        typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
      if (track && setCookies.length > 0) {
        applySetCookies(jar, setCookies)
      }

      const text = await res.text()
      let parsed: unknown
      const contentType = res.headers.get('content-type') ?? ''
      if (
        text.length > 0 &&
        (contentType.includes('application/json') || contentType.includes('+json'))
      ) {
        try {
          parsed = JSON.parse(text)
        } catch (_error) {
          // Non-parseable JSON response body: keep `body` undefined while preserving `text`.
        }
      }

      const response: TestResponse<T> = {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        text,
        body: parsed as T,
        setCookies,
        expectJson: ((
          expectedStatus?: number,
          guard?: (value: unknown) => value is unknown,
        ): unknown =>
          guard
            ? expectJsonResponse(response, expectedStatus, guard)
            : expectJsonResponse(response, expectedStatus)) as TestResponse<T>['expectJson'],
      }

      return response
    }

    return {
      baseUrl,
      request,
      get: <T = unknown>(path: string, opts?: TestRequestOptions) => request<T>('GET', path, opts),
      post: <T = unknown>(path: string, body?: unknown, opts?: Omit<TestRequestOptions, 'body'>) =>
        request<T>('POST', path, { ...opts, body }),
      put: <T = unknown>(path: string, body?: unknown, opts?: Omit<TestRequestOptions, 'body'>) =>
        request<T>('PUT', path, { ...opts, body }),
      patch: <T = unknown>(path: string, body?: unknown, opts?: Omit<TestRequestOptions, 'body'>) =>
        request<T>('PATCH', path, { ...opts, body }),
      delete: <T = unknown>(path: string, opts?: TestRequestOptions) =>
        request<T>('DELETE', path, opts),
      getCookies: () => Object.fromEntries(jar.entries()),
      clearCookies: () => jar.clear(),
    }
  }

  const rootClient = makeClient({ headers: defaultHeaders, cookies: trackCookies })

  return {
    ...rootClient,
    server,
    createClient: (clientOptions = {}) =>
      makeClient({
        headers: { ...defaultHeaders, ...(clientOptions.headers ?? {}) },
        cookies: clientOptions.cookies ?? trackCookies,
      }),
    close: async () => {
      if (!server.listening) return
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}
