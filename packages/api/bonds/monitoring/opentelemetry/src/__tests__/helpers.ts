/**
 * Shared test helpers: the mocked global `fetch`, OTLP/HTTP response
 * builders, a reader for the requests the exporter made, and the `OTEL_*`
 * environment reset every suite starts from.
 *
 * @module
 */

import { expect, vi } from 'vitest'

import type { getLogger } from '@molecule/api-bond'

/** The global `fetch` every export goes through (the bond has no SDK). */
export const mockFetch = vi.fn<typeof fetch>()

/** The `OTEL_*` variables this bond reads on each export. */
export const OTEL_ENV_KEYS = [
  'OTEL_SERVICE_NAME',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_RESOURCE_ATTRIBUTES',
] as const

/** Unsets every `OTEL_*` variable so the host's own environment never leaks into a test. */
export const clearOtelEnv = (): void => {
  for (const key of OTEL_ENV_KEYS) vi.stubEnv(key, undefined)
}

/**
 * Builds the answer an OTLP/HTTP endpoint gives an accepted export.
 * @param body - The JSON response body (`{}` for a full success).
 * @returns The 200 response.
 */
export const accepted = (body: unknown = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a failed OTLP/HTTP answer.
 * @param status - The HTTP status.
 * @param body - The raw response body.
 * @param headers - Extra response headers (`Retry-After`).
 * @returns The response.
 */
export const failed = (status: number, body = '', headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers })

/** One request the exporter made, decoded. */
export interface CapturedRequest {
  /** The URL posted to. */
  url: string
  /** The `fetch` options. */
  init: RequestInit
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body. */
  body: unknown
}

/**
 * Reads one request the exporter made.
 * @param index - Which `fetch` call (0 = the first).
 * @returns The decoded request.
 */
export const capturedRequest = (index = 0): CapturedRequest => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: input instanceof Request ? input.url : String(input),
    init,
    headers: new Headers(init.headers),
    body: JSON.parse(String(init.body)),
  }
}

/**
 * Lists the URLs of every request the exporter made, in order.
 * @returns The URLs.
 */
export const requestedUrls = (): string[] =>
  mockFetch.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))

/**
 * Reads the bodies of every request posted to one signal path.
 * @param path - `/v1/metrics` or `/v1/traces`.
 * @returns The parsed bodies, in order.
 */
export const bodiesFor = (path: string): unknown[] =>
  mockFetch.mock.calls
    .map((_call, index) => capturedRequest(index))
    .filter(({ url }) => new URL(url).pathname.endsWith(path))
    .map(({ body }) => body)

/** The logger shape `getLogger()` returns, mocked. */
export type MockLogger = { [Level in keyof ReturnType<typeof getLogger>]: ReturnType<typeof vi.fn> }

/**
 * Builds a logger whose every level is a spy.
 * @returns The mock logger, ready for `bond('logger', ...)`.
 */
export const createMockLogger = (): MockLogger => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
})

/**
 * Lets pending promise chains run through real event-loop turns until
 * `condition` holds (fake timers in these suites never fake `setImmediate`).
 * @param condition - What must become true.
 * @param turns - How many event-loop turns to allow.
 */
export const until = async (condition: () => boolean, turns = 200): Promise<void> => {
  for (let turn = 0; turn < turns && !condition(); turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  expect(condition()).toBe(true)
}

/**
 * A promise that settles only when the test says so.
 * @returns The promise and its resolve/reject controls.
 */
export const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} => {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
