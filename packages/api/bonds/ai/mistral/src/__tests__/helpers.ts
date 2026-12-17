/**
 * Shared fixtures for the Mistral bond's tests. No test in this package
 * touches the network: `fetch` is always a stub answering with these.
 *
 * @module
 */

import type { Mock } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

/** The stubbed global `fetch`. */
export type FetchMock = Mock<
  (input: string | URL | Request, init?: RequestInit) => Promise<Response>
>

/** The environment variables this bond reads. */
const ENV_KEYS = ['MISTRAL_API_KEY', 'MISTRAL_MODEL', 'MISTRAL_BASE_URL', 'LOG_LEVEL'] as const

/**
 * Remembers the bond's environment variables so a test can change them freely.
 * @returns A function that puts the remembered values back.
 */
export function snapshotEnv(): () => void {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  return () => {
    for (const [key, value] of saved) {
      // Assigning `undefined` would store the string "undefined" — delete instead.
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/**
 * Builds a JSON `Response` the way Mistral answers.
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
 * Builds a `Response` whose body streams the given pieces, one per read.
 * @param pieces - The raw text of each read.
 * @param onCancel - Called when the consumer cancels the body.
 * @returns The response.
 */
export function streamResponse(pieces: string[], onCancel?: () => void): Response {
  const encoder = new TextEncoder()
  let next = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < pieces.length) controller.enqueue(encoder.encode(pieces[next++]))
      else controller.close()
    },
    cancel() {
      onCancel?.()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * Builds a streaming `Response` from SSE lines, each sent as its own read.
 * @param lines - The SSE lines, without their newline.
 * @returns The response.
 */
export function sseResponse(lines: string[]): Response {
  return streamResponse(lines.map((line) => `${line}\n\n`))
}

/**
 * Builds one SSE `data:` line carrying a completion chunk.
 * @param delta - The chunk's delta.
 * @param extra - Fields merged into the chunk (`usage`, …).
 * @param finishReason - The choice's finish reason.
 * @returns The SSE line.
 */
export function chunkLine(
  delta: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  finishReason: string | null = null,
): string {
  return `data: ${JSON.stringify({
    id: 'cmpl-stream-1',
    object: 'chat.completion.chunk',
    model: 'mistral-medium-2508',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  })}`
}

/** The last chunk of a normal stream: a finish reason and the usage. */
export const FINAL_CHUNK = chunkLine(
  {},
  { usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } },
  'stop',
)

/**
 * Builds a non-streaming completion body.
 * @param message - The assistant message's fields.
 * @param extra - Fields merged into the completion (`usage`, …).
 * @param finishReason - The choice's finish reason.
 * @returns The completion body.
 */
export function completion(
  message: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  finishReason = 'stop',
): Record<string, unknown> {
  return {
    id: 'cmpl-1',
    object: 'chat.completion',
    model: 'mistral-medium-2508',
    choices: [
      { index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...extra,
  }
}

/**
 * Drains a chat call.
 * @param events - The call's event stream.
 * @returns Every event it yielded.
 */
export async function collect(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

/** One request the bond made, as `fetch` received it. */
export interface SentRequest {
  url: string
  init: RequestInit
  headers: Headers
  /** The parsed JSON body (`{}` when the request had none). */
  body: Record<string, unknown>
}

/**
 * Reads a request the bond made.
 * @param mockFetch - The stubbed `fetch`.
 * @param call - Which call to read (0 is the first).
 * @returns The URL, options, headers and parsed JSON body of that call.
 */
export function requestOf(mockFetch: FetchMock, call = 0): SentRequest {
  const args = mockFetch.mock.calls[call]
  if (!args) throw new Error(`fetch call ${call} was not made`)
  const [input, init = {}] = args
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
  }
}
