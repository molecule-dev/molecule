import type { IncomingHttpHeaders } from 'node:http'
import type { Readable } from 'node:stream'

/** Options for parsing raw binary or text request bodies with a byte limit. */
export interface RawParserOptions {
  /** Maximum accepted payload size (e.g. `'100kb'`, `'2mb'`, or a byte count). Defaults to `'100kb'`. */
  limit?: string | number
  /** Content type(s) to match (e.g. `'application/octet-stream'`, `'application/json'`). */
  type?: string | string[]
}

/** Incoming request shape expected by the NestJS body parser middleware. */
export interface NestBodyRequest {
  /** Lowercased HTTP headers. */
  headers?: IncomingHttpHeaders & Record<string, string | string[] | undefined>
  /** Underlying Node readable stream (Express `IncomingMessage` or adapted stream). */
  raw?: Readable & { complete?: boolean; readableEnded?: boolean }
  /** Parsed request body. */
  body?: unknown
  /** Unparsed UTF-8 body string captured for webhook signature verification. */
  rawBody?: string
  /** Whether the request stream has ended when the request itself is a stream. */
  readableEnded?: boolean
  /** Whether the HTTP message finished arriving. */
  complete?: boolean
}
