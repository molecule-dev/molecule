/**
 * Shared fixtures for the Groq bond's tests. Nothing here touches the network:
 * every test stubs the global `fetch` with {@link mockFetch}.
 *
 * @module
 */

import { vi } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

/** The stand-in for the global `fetch` the bond's transport calls. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The environment variables the bond reads, saved so each test can restore them. */
const ENV_KEYS = ['GROQ_API_KEY', 'GROQ_MODEL', 'GROQ_BASE_URL', 'LOG_LEVEL'] as const

/** The API key every test starts with. */
export const TEST_API_KEY = 'gsk_test_key'

/**
 * Stub `fetch` and start from a known environment: a key, no model or base URL
 * override, and a silent console logger.
 *
 * @returns A function that puts the original environment back.
 */
export function setupEnvironment(): () => void {
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]))
  vi.stubGlobal('fetch', mockFetch)
  process.env.GROQ_API_KEY = TEST_API_KEY
  delete process.env.GROQ_MODEL
  delete process.env.GROQ_BASE_URL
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
 * Build a JSON `Response` the way Groq answers.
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
 * Build a streaming `Response` from raw text pieces, one `read()` per piece.
 *
 * @param pieces - The body, cut wherever the test wants the reads to split.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export function streamResponse(pieces: string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

/**
 * Build an SSE `Response` from chunk objects, ending with `data: [DONE]`.
 *
 * @param chunks - The chunk objects, one SSE event (and one `read()`) each.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export function sseResponse(chunks: unknown[], headers: Record<string, string> = {}): Response {
  return streamResponse(
    [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'],
    headers,
  )
}

/**
 * A minimal successful completion.
 *
 * @param content - The assistant's reply text.
 * @returns The completion body.
 */
export function completion(content = 'Hello'): Record<string, unknown> {
  return {
    id: 'chatcmpl-1',
    model: 'openai/gpt-oss-120b',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}

/** One request as the transport sent it. */
export interface SentRequest {
  /** The request URL. */
  url: string
  /** The `fetch` init the transport passed. */
  init: RequestInit
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body (empty for a request without one). */
  body: Record<string, unknown>
}

/**
 * Read a request the transport made.
 *
 * @param index - Which `fetch` call to read (the first by default).
 * @returns The URL, init, headers and parsed JSON body of that call.
 */
export function sentRequest(index = 0): SentRequest {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
  }
}

/**
 * Every event a stream yields, in order.
 *
 * @param stream - The provider's chat stream.
 * @returns The events.
 */
export async function collect(stream: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

/**
 * The events of one type, narrowed to that type.
 *
 * @param events - The collected events.
 * @param type - The event type to keep.
 * @returns The matching events.
 */
export function ofType<T extends ChatEvent['type']>(
  events: ChatEvent[],
  type: T,
): Array<Extract<ChatEvent, { type: T }>> {
  return events.filter((event): event is Extract<ChatEvent, { type: T }> => event.type === type)
}
