import type express from 'express'

import { type CookieOptions, serializeCookie } from '@molecule/api-middleware-cookie-parser-nestjs'
import type { MoleculeResponse } from '@molecule/api-resource'

import type { NestAdaptedRequest } from './types.js'

const NO_BODY_STATUSES = new Set([204, 205, 304])

/**
 * Stores Molecule response state for a NestJS request and flushes it cleanly to an Express
 * `Response`. Supports buffered JSON/text/binary payloads, multi-value `Set-Cookie` headers,
 * header removal sanitization, and chunked/SSE streaming.
 */
export class ResourceResponse implements MoleculeResponse {
  readonly locals: MoleculeResponse['locals'] = Object.create(null)
  readonly headers = new Map<string, string | string[]>()
  private readonly removedHeaders = new Set<string>()
  private readonly cookies: string[] = []
  private readonly sentListeners: Array<() => void> = []
  private readonly finishListeners: Array<() => void> = []
  private body: string | Buffer | null = null
  private streaming = false
  private finished = false
  private expressFlushed = false
  private finishEmitted = false
  private expressResponse?: express.Response
  private headRequest = false
  statusCode = 200
  sent = false

  /**
   * Creates response state bound to one NestJS-adapted request.
   * @param request - The adapted Molecule request (used for signed cookie secret lookup).
   */
  constructor(private readonly request: NestAdaptedRequest) {}

  /** Whether a response has already been sent or started streaming. */
  get headersSent(): boolean {
    return this.sent
  }

  /**
   * Attaches the underlying Express response for live chunked/SSE streaming and finish events.
   * @param res - Underlying Express response.
   * @param head - Whether the request method is `HEAD`.
   */
  attachExpressResponse(res: express.Response, head: boolean): void {
    this.expressResponse = res
    this.headRequest = head
  }

  /**
   * Registers a one-shot callback invoked when `sent` transitions to `true`.
   * @param listener - Callback notified on completion or stream start.
   */
  onSent(listener: () => void): void {
    if (this.sent) {
      listener()
      return
    }
    this.sentListeners.push(listener)
  }

  /**
   * Registers an Express-style response lifecycle listener (`'finish'` or `'close'`).
   * @param event - Event name.
   * @param listener - Callback function.
   */
  once(event: string, listener: () => void): void {
    if (event === 'finish' || event === 'close') {
      if (this.finishEmitted) {
        listener()
        return
      }
      this.finishListeners.push(listener)
    }
  }

  /** Marks the underlying HTTP response as finished and notifies `'finish'` listeners. */
  emitFinish(): void {
    if (this.finishEmitted) return
    this.finishEmitted = true
    const listeners = this.finishListeners.splice(0)
    for (const listener of listeners) listener()
  }

  /** Clears queued `Set-Cookie` headers (used by error sanitization). */
  clearCookies(): void {
    this.cookies.length = 0
    this.removedHeaders.add('set-cookie')
  }

  /**
   * Sets the HTTP status code.
   * @param code - Integer HTTP status code (200-599).
   * @returns This response for chaining.
   */
  status(code: number): this {
    if (!Number.isInteger(code) || code < 200 || code > 599) {
      throw new RangeError('Resource response status must be an integer from 200 to 599.')
    }
    this.statusCode = code
    return this
  }

  /**
   * Serializes a payload as JSON with `application/json; charset=utf-8`.
   * @param body - Value to JSON-stringify.
   */
  json(body: unknown): void {
    this.setHeader('content-type', 'application/json; charset=utf-8')
    this.send(JSON.stringify(body))
  }

  /**
   * Sends a response body with the default content type matching Express, Hono, and Fastify.
   * @param body - String, binary buffer, object, or empty value.
   */
  send(body: unknown): void {
    if (this.finished) return
    if (body === undefined || body === null) {
      this.body = null
    } else if (typeof body === 'string') {
      if (!this.headers.has('content-type')) {
        this.setHeader('content-type', 'text/html; charset=utf-8')
      }
      this.body = body
    } else if (Buffer.isBuffer(body)) {
      if (!this.headers.has('content-type')) {
        this.setHeader('content-type', 'application/octet-stream')
      }
      this.body = Buffer.from(body)
    } else if (body instanceof Uint8Array) {
      if (!this.headers.has('content-type')) {
        this.setHeader('content-type', 'application/octet-stream')
      }
      this.body = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    } else {
      this.json(body)
      return
    }
    this.end()
  }

  /**
   * Completes the response and closes its stream when streaming.
   * @param chunk - Optional final string or binary chunk.
   */
  end(chunk?: string | Uint8Array): void {
    if (this.finished) return
    if (this.streaming) {
      this.finished = true
      if (this.expressResponse && !this.expressResponse.writableEnded) {
        if (chunk !== undefined && !this.headRequest) {
          this.expressResponse.end(typeof chunk === 'string' ? chunk : Buffer.from(chunk))
        } else {
          this.expressResponse.end()
        }
      }
      this.markSent()
      return
    }
    if (chunk !== undefined) {
      this.body = typeof chunk === 'string' ? chunk : Buffer.from(chunk)
    }
    this.finished = true
    this.markSent()
  }

  /**
   * Sets multiple outgoing response headers.
   * @param headers - Map of header names to values.
   */
  set(headers: Record<string, string>): void {
    for (const [name, value] of Object.entries(headers)) {
      this.setHeader(name, value)
    }
  }

  /**
   * Sets or replaces one outgoing response header.
   * @param name - Header name.
   * @param value - Header value or array of values.
   */
  setHeader(name: string, value: string | string[]): void {
    const key = name.toLowerCase()
    this.removedHeaders.delete(key)
    this.headers.set(key, value)
  }

  /**
   * Reads a previously set outgoing header (used by middleware such as CORS).
   * @param name - Header name.
   * @returns The header value string, or `undefined`.
   */
  getHeader(name: string): string | undefined {
    const value = this.headers.get(name.toLowerCase())
    if (Array.isArray(value)) return value.join(', ')
    return value
  }

  /**
   * Removes a previously set outgoing header.
   * @param name - Header name.
   */
  removeHeader(name: string): void {
    const key = name.toLowerCase()
    this.headers.delete(key)
    this.removedHeaders.add(key)
  }

  /**
   * Appends a `Set-Cookie` header using Express-compatible signing and attributes.
   * @param name - Cookie name.
   * @param value - Cookie value.
   * @param options - Cookie attributes (millisecond `maxAge`, `httpOnly`, `secure`, `sameSite`, `signed`).
   */
  cookie(name: string, value: string, options: CookieOptions = {}): void {
    this.removedHeaders.delete('set-cookie')
    this.cookies.push(serializeCookie(name, value, options, this.request.secret))
  }

  /**
   * Expires a cookie using the same scope attributes as the original cookie.
   * @param name - Cookie name.
   * @param options - Cookie attributes (`path`, `domain`, etc.).
   */
  clearCookie(name: string, options: CookieOptions = {}): void {
    this.cookie(name, '', { ...options, maxAge: undefined, expires: new Date(1) })
  }

  /** Starts a streamed response (e.g. Server-Sent Events or chunked transfer). */
  flushHeaders(): void {
    if (this.sent) return
    this.streaming = true
    this.expressFlushed = true
    if (this.expressResponse && !this.expressResponse.headersSent) {
      this.applyHeadersToExpress(this.expressResponse)
      this.expressResponse.status(this.statusCode)
      this.expressResponse.flushHeaders()
    }
    this.markSent()
  }

  /**
   * Writes a chunk to a streamed response.
   * @param chunk - String or binary chunk.
   * @returns Backpressure signal from the underlying stream.
   */
  write(chunk: string | Uint8Array): boolean {
    if (this.finished) return false
    this.flushHeaders()
    if (!this.expressResponse || this.expressResponse.writableEnded || this.headRequest) {
      return false
    }
    return this.expressResponse.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk))
  }

  /**
   * Copies accumulated headers and cookies onto an Express response.
   * @param res - Target Express response.
   * @param onlyIfMissing - When true, preserves headers already set by a native NestJS route.
   */
  applyHeadersToExpress(res: express.Response, onlyIfMissing = false): void {
    if (res.headersSent) return
    for (const removed of this.removedHeaders) {
      res.removeHeader(removed)
    }
    for (const [name, value] of this.headers) {
      if (onlyIfMissing && res.hasHeader(name)) continue
      res.setHeader(name, value)
    }
    if (this.cookies.length > 0) {
      const existing = res.getHeader('set-cookie')
      const combined = existing
        ? [
            ...(Array.isArray(existing) ? existing.map(String) : [String(existing)]),
            ...this.cookies,
          ]
        : [...this.cookies]
      res.setHeader('set-cookie', combined)
    }
  }

  /**
   * Finalizes headers, cookies, status code, and payload on an Express response.
   * @param res - Target Express response.
   * @param head - Whether the request method is `HEAD` (suppresses response body).
   */
  flushToExpress(res: express.Response, head: boolean): void {
    if (this.expressFlushed || res.headersSent || res.writableEnded) return
    this.expressFlushed = true

    if (NO_BODY_STATUSES.has(this.statusCode)) {
      this.headers.delete('content-type')
      if (this.statusCode !== 204 || this.headers.get('content-length') !== '0') {
        this.headers.delete('content-length')
      }
      this.applyHeadersToExpress(res)
      res.status(this.statusCode).end()
      return
    }

    if (typeof this.body === 'string' && !this.headers.has('content-length')) {
      this.headers.set('content-length', String(Buffer.byteLength(this.body, 'utf8')))
    } else if (Buffer.isBuffer(this.body) && !this.headers.has('content-length')) {
      this.headers.set('content-length', String(this.body.byteLength))
    }

    this.applyHeadersToExpress(res)
    res.status(this.statusCode)
    if (head || this.body === null) {
      res.end()
      return
    }
    res.end(this.body)
  }

  /** Marks the response as sent and notifies waiting middleware listeners. */
  private markSent(): void {
    if (this.sent) return
    this.sent = true
    const listeners = this.sentListeners.splice(0)
    for (const listener of listeners) listener()
  }
}
