/**
 * Default APNs transport — a `fetch`-shaped client over Node's built-in `node:http2`.
 *
 * Apple's Provider API only speaks HTTP/2, and Node's global `fetch` negotiates HTTP/1.1
 * unless it is given an HTTP/2-enabled dispatcher, so this bond ships its own tiny client.
 * One session per origin is kept open and reused for every notification (Apple treats rapid
 * connect/disconnect cycles as a denial-of-service attempt); it is forgotten on `GOAWAY`,
 * error or close and reopened on the next send. The session holds the event loop open only
 * while a request is in flight, so an idle provider never keeps the process alive.
 *
 * @module
 */

import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  connect,
  constants,
  type IncomingHttpHeaders,
} from 'node:http2'

import type { ApnsFetch, ApnsHttp2Transport, ApnsHttp2TransportOptions } from './types.js'

/** Milliseconds an APNs request may stay idle before the default transport cancels it. */
export const APNS_DEFAULT_REQUEST_TIMEOUT_MS = 30_000

interface PooledSession {
  session: ClientHttp2Session
  inFlight: number
}

/**
 * Copies HTTP/2 response headers into a `Headers` object, dropping pseudo-headers (`:status`).
 *
 * @param headers - The raw HTTP/2 response headers.
 * @returns The regular response headers.
 */
function toResponseHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers()
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(':') || value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) result.append(key, item)
    } else {
      result.set(key, String(value))
    }
  }
  return result
}

/**
 * Creates the default APNs transport: a pooled `node:http2` client exposed as a
 * `fetch`-shaped function.
 *
 * @param options - Optional request idle timeout.
 * @returns The transport's `fetch` function and a `close()` for graceful shutdown.
 */
export function createHttp2Transport(options: ApnsHttp2TransportOptions = {}): ApnsHttp2Transport {
  const timeoutMs = options.requestTimeoutMs ?? APNS_DEFAULT_REQUEST_TIMEOUT_MS
  const pool = new Map<string, PooledSession>()

  const acquire = (origin: string): PooledSession => {
    const existing = pool.get(origin)
    if (existing && !existing.session.closed && !existing.session.destroyed) {
      return existing
    }
    const session = connect(origin)
    const entry: PooledSession = { session, inFlight: 0 }
    const forget = (): void => {
      if (pool.get(origin) === entry) pool.delete(origin)
    }
    // In-flight streams receive the session's failure themselves; this listener only stops an
    // error on an idle session from becoming an uncaught exception.
    session.on('error', forget)
    session.on('goaway', forget)
    session.on('close', forget)
    session.unref()
    pool.set(origin, entry)
    return entry
  }

  const release = (entry: PooledSession): void => {
    entry.inFlight -= 1
    if (entry.inFlight === 0 && !entry.session.destroyed) {
      entry.session.unref()
    }
  }

  const fetch: ApnsFetch = (url, init) =>
    new Promise<Response>((resolve, reject) => {
      let target: URL
      let entry: PooledSession
      try {
        target = new URL(url)
        entry = acquire(target.origin)
      } catch (error) {
        reject(error)
        return
      }

      entry.inFlight += 1
      entry.session.ref()
      let settled = false
      const settle = (outcome: () => void): void => {
        if (settled) return
        settled = true
        release(entry)
        outcome()
      }

      let stream: ClientHttp2Stream
      try {
        stream = entry.session.request({
          ':method': init.method,
          ':path': `${target.pathname}${target.search}`,
          ...init.headers,
        })
      } catch (error) {
        settle(() => reject(error))
        return
      }

      let status = 0
      let responseHeaders = new Headers()
      const chunks: Buffer[] = []
      stream.on('response', (headers) => {
        status = Number(headers[':status'])
        responseHeaders = toResponseHeaders(headers)
      })
      stream.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      stream.on('end', () => {
        settle(() => {
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            reject(
              new Error(`APNs HTTP/2 stream ended without a valid response status (${status})`),
            )
            return
          }
          // Bytes, not a string: a string body would make `Response` invent a
          // `content-type: text/plain` header that APNs never sent.
          const body = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : null
          resolve(new Response(body, { status, headers: responseHeaders }))
        })
      })
      stream.on('error', (error) => {
        settle(() => reject(error))
      })
      stream.on('close', () => {
        settle(() =>
          reject(new Error(`APNs HTTP/2 stream closed before a response (code ${stream.rstCode})`)),
        )
      })
      stream.setTimeout(timeoutMs, () => {
        stream.close(constants.NGHTTP2_CANCEL)
        settle(() => reject(new Error(`APNs request timed out after ${timeoutMs} ms`)))
      })
      stream.end(init.body)
    })

  return {
    fetch,
    close(): void {
      for (const entry of pool.values()) {
        if (!entry.session.closed && !entry.session.destroyed) entry.session.close()
      }
      pool.clear()
    },
  }
}
