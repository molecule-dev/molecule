/**
 * Shared fixtures for the OpenRouter bond's tests. Nothing here touches the
 * network: every test stubs the global `fetch` with {@link mockFetch}.
 *
 * @module
 */

import { vi } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

/** The stand-in for the global `fetch` the bond's transport calls. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The environment variables the bond reads, saved so each test can restore them. */
const ENV_KEYS = [
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
  'OPENROUTER_SITE_URL',
  'OPENROUTER_APP_NAME',
  'OPENROUTER_BASE_URL',
  'LOG_LEVEL',
] as const

/** The API key every test starts with. */
export const TEST_API_KEY = 'sk-or-v1-test-key'

/**
 * Stub `fetch` and start from a known environment: a key, no model, base URL
 * or attribution override, and a silent console logger.
 *
 * @returns A function that puts the original environment back.
 */
export function setupEnvironment(): () => void {
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]))
  vi.stubGlobal('fetch', mockFetch)
  process.env.OPENROUTER_API_KEY = TEST_API_KEY
  delete process.env.OPENROUTER_MODEL
  delete process.env.OPENROUTER_SITE_URL
  delete process.env.OPENROUTER_APP_NAME
  delete process.env.OPENROUTER_BASE_URL
  process.env.LOG_LEVEL = 'silent'
  return () => {
    vi.unstubAllGlobals()
    for (const [key, value] of saved) {
      // Assigning `undefined` would store the string "undefined".
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/**
 * Build a JSON `Response` the way OpenRouter answers.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/**
 * Build a streaming `Response` whose body delivers each string as its own read.
 *
 * @param reads - The raw text of each read, SSE framing included.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export function sseResponse(reads: string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const read of reads) controller.enqueue(encoder.encode(read))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

/**
 * One SSE `data:` event carrying a JSON chunk, blank line included.
 *
 * @param chunk - The chunk to serialize.
 * @returns The SSE text.
 */
export function sseData(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`
}

/** The SSE terminator OpenRouter sends after the last chunk. */
export const SSE_DONE = 'data: [DONE]\n\n'

/**
 * A chat-completion chunk carrying one delta.
 *
 * @param delta - The delta.
 * @param extra - Extra top-level chunk fields.
 * @returns The chunk.
 */
export function deltaChunk(
  delta: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'gen-123',
    object: 'chat.completion.chunk',
    model: 'openai/gpt-4o-mini',
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra,
  }
}

/**
 * Drain an async iterable into an array.
 *
 * @param iterable - The events to collect.
 * @returns Every event, in order.
 */
export async function collect(iterable: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

/** One request as the mocked `fetch` received it. */
export interface CapturedRequest {
  /** The request URL. */
  url: string
  /** The `RequestInit` passed. */
  init: RequestInit
  /** The request headers. */
  headers: Record<string, string>
  /** The parsed JSON body, or `undefined` when there was none. */
  body: Record<string, unknown> | undefined
}

/**
 * The `index`th request the mocked `fetch` received.
 *
 * @param index - Which call (0-based); the last call when omitted.
 * @returns The captured request.
 */
export function capturedRequest(index?: number): CapturedRequest {
  const calls = mockFetch.mock.calls
  const call = calls[index ?? calls.length - 1]
  if (!call) throw new Error('fetch was not called')
  const [input, init = {}] = call
  return {
    url: String(input),
    init,
    headers: (init.headers ?? {}) as Record<string, string>,
    body:
      typeof init.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined,
  }
}
