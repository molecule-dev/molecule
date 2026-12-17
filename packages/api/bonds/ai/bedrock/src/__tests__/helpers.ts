/**
 * Shared fixtures for the Amazon Bedrock bond's tests. Nothing here touches
 * the network: every test stubs the global `fetch` with {@link mockFetch}.
 *
 * Frames are encoded here with `node:zlib`'s own `crc32`, independently of the
 * bond's CRC table, so a checksum bug in the decoder cannot hide behind an
 * encoder that shares it.
 *
 * @module
 */

import { crc32 } from 'node:zlib'

import { vi } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

/** The stand-in for the global `fetch` the bond's transport calls. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The environment variables the bond reads, saved so each test can restore them. */
const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'BEDROCK_REGION',
  'BEDROCK_MODEL',
  'BEDROCK_BASE_URL',
  'LOG_LEVEL',
] as const

/** The access key ID every test starts with (the AWS documentation example). */
export const TEST_ACCESS_KEY_ID = 'AKIDEXAMPLE'
/** The secret access key every test starts with (the AWS documentation example). */
export const TEST_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'

/**
 * Stub `fetch` and start from a known environment: a key pair, no session
 * token, region, model or base URL override, and a silent console logger.
 *
 * @returns A function that puts the original environment back.
 */
export function setupEnvironment(): () => void {
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]))
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.AWS_ACCESS_KEY_ID = TEST_ACCESS_KEY_ID
  process.env.AWS_SECRET_ACCESS_KEY = TEST_SECRET_ACCESS_KEY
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
 * Build a JSON `Response` the way Bedrock answers.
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

/** A typed EventStream header value for {@link encodeFrame}. */
export type TestHeader =
  | { type: 'bool'; value: boolean }
  | { type: 'byte'; value: number }
  | { type: 'short'; value: number }
  | { type: 'integer'; value: number }
  | { type: 'long'; value: bigint }
  | { type: 'binary'; value: Uint8Array }
  | { type: 'string'; value: string }
  | { type: 'timestamp'; value: Date }
  | { type: 'uuid'; value: string }

/**
 * The type byte and 16-bit length that precede a byte-array or string header value.
 *
 * @param type - The header type (6 or 7).
 * @param length - The value length in bytes.
 * @returns The three prefix bytes.
 */
function lengthPrefixed(type: number, length: number): Buffer {
  const b = Buffer.alloc(3)
  b.writeUInt8(type, 0)
  b.writeUInt16BE(length, 1)
  return b
}

/**
 * Encode one header's type byte and value.
 *
 * @param header - The typed value.
 * @returns The encoded bytes (type byte first).
 */
function encodeHeaderValue(header: TestHeader): Buffer {
  switch (header.type) {
    case 'bool':
      return Buffer.from([header.value ? 0 : 1])
    case 'byte': {
      const b = Buffer.alloc(2)
      b.writeUInt8(2, 0)
      b.writeInt8(header.value, 1)
      return b
    }
    case 'short': {
      const b = Buffer.alloc(3)
      b.writeUInt8(3, 0)
      b.writeInt16BE(header.value, 1)
      return b
    }
    case 'integer': {
      const b = Buffer.alloc(5)
      b.writeUInt8(4, 0)
      b.writeInt32BE(header.value, 1)
      return b
    }
    case 'long': {
      const b = Buffer.alloc(9)
      b.writeUInt8(5, 0)
      b.writeBigInt64BE(header.value, 1)
      return b
    }
    case 'binary':
      return Buffer.concat([lengthPrefixed(6, header.value.length), Buffer.from(header.value)])
    case 'string': {
      const value = Buffer.from(header.value, 'utf8')
      return Buffer.concat([lengthPrefixed(7, value.length), value])
    }
    case 'timestamp': {
      const b = Buffer.alloc(9)
      b.writeUInt8(8, 0)
      b.writeBigInt64BE(BigInt(header.value.getTime()), 1)
      return b
    }
    case 'uuid':
      return Buffer.concat([Buffer.from([9]), Buffer.from(header.value.replace(/-/g, ''), 'hex')])
  }
}

/**
 * Encode one AWS EventStream message.
 *
 * @param headers - Headers by name; a plain string is a string header.
 * @param payload - The payload: an object (JSON-encoded), a string or raw bytes.
 * @returns The framed message.
 */
export function encodeFrame(
  headers: Record<string, string | TestHeader>,
  payload: unknown = {},
): Uint8Array {
  const headerBytes = Buffer.concat(
    Object.entries(headers).map(([name, value]) => {
      const nameBytes = Buffer.from(name)
      const typed: TestHeader = typeof value === 'string' ? { type: 'string', value } : value
      return Buffer.concat([Buffer.from([nameBytes.length]), nameBytes, encodeHeaderValue(typed)])
    }),
  )
  const body =
    payload instanceof Uint8Array
      ? Buffer.from(payload)
      : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  const total = 12 + headerBytes.length + body.length + 4
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(total, 0)
  prelude.writeUInt32BE(headerBytes.length, 4)
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8)
  const withoutCrc = Buffer.concat([prelude, headerBytes, body])
  const trailer = Buffer.alloc(4)
  trailer.writeUInt32BE(crc32(withoutCrc), 0)
  return new Uint8Array(Buffer.concat([withoutCrc, trailer]))
}

/**
 * Encode a ConverseStream event frame.
 *
 * @param eventType - The `:event-type` (`contentBlockDelta`, `messageStop`, …).
 * @param payload - The event payload.
 * @returns The framed message.
 */
export function eventFrame(eventType: string, payload: Record<string, unknown>): Uint8Array {
  return encodeFrame(
    { ':message-type': 'event', ':event-type': eventType, ':content-type': 'application/json' },
    payload,
  )
}

/**
 * Encode a ConverseStream exception frame.
 *
 * @param exceptionType - The `:exception-type` (`throttlingException`, …).
 * @param message - The exception message.
 * @returns The framed message.
 */
export function exceptionFrame(exceptionType: string, message: string): Uint8Array {
  return encodeFrame(
    {
      ':message-type': 'exception',
      ':exception-type': exceptionType,
      ':content-type': 'application/json',
    },
    { message },
  )
}

/**
 * Join frames into one byte array.
 *
 * @param frames - The frames.
 * @returns The concatenated bytes.
 */
export function concatFrames(frames: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(frames.map((frame) => Buffer.from(frame))))
}

/**
 * Build a 200 ConverseStream response whose body delivers `chunks` one read at a time.
 *
 * @param chunks - The body chunks, in order (frames, or arbitrary slices of them).
 * @param headers - Extra response headers.
 * @returns The response.
 */
export function streamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/vnd.amazon.eventstream', ...headers },
  })
}

/**
 * The frames of a complete text reply: "Hello world", 12 input and 3 output tokens.
 *
 * @returns The frames, one per event.
 */
export function textReplyFrames(): Uint8Array[] {
  return [
    eventFrame('messageStart', { role: 'assistant', p: 'abcd' }),
    eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hello' } }),
    eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: ' world' } }),
    eventFrame('contentBlockStop', { contentBlockIndex: 0 }),
    eventFrame('messageStop', { stopReason: 'end_turn' }),
    eventFrame('metadata', {
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      metrics: { latencyMs: 120 },
    }),
  ]
}

/**
 * Drain an event stream into an array.
 *
 * @param events - The chat events.
 * @returns Every event, in order.
 */
export async function collect(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

/**
 * The request a `fetch` call was made with.
 *
 * @param call - The 0-based call index.
 * @returns The URL, init and parsed JSON body.
 */
export function fetchCall(call = 0): {
  url: string
  init: RequestInit
  headers: Record<string, string>
  body: Record<string, unknown>
} {
  const [input, init] = mockFetch.mock.calls[call]
  const requestInit = init ?? {}
  return {
    url: String(input),
    init: requestInit,
    headers: { ...(requestInit.headers as Record<string, string>) },
    body: JSON.parse(String(requestInit.body)) as Record<string, unknown>,
  }
}
