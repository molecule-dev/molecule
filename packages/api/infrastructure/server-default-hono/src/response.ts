import { type CookieOptions, serializeCookie } from '@molecule/api-middleware-cookie-parser-hono'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

const text = new TextEncoder()
const noBody = new Set([204, 205, 304])

/** Stores Molecule response state and converts it to a Web-standard Fetch response. */
export class ResourceResponse implements MoleculeResponse {
  readonly locals: MoleculeResponse['locals'] = Object.create(null)
  readonly headers = new Headers()
  private readonly cookies: Array<() => Promise<string>> = []
  private statusCode = 200
  private body: BodyInit | null = null
  private stream?: ReadableStreamDefaultController<Uint8Array>
  private finished = false
  sent = false

  /** Creates response state for one request and its disconnect handler. */
  constructor(
    private readonly request: MoleculeRequest & { cookieKey?: CryptoKey },
    private readonly cancelStream: () => void,
  ) {}

  /** Sets the HTTP status code. */
  status(code: number): this {
    if (!Number.isInteger(code) || code < 200 || code > 599) {
      throw new RangeError('Resource response status must be an integer from 200 to 599.')
    }
    this.statusCode = code
    return this
  }

  /** Serializes the response as JSON using the Express content type. */
  json(body: unknown): void {
    this.headers.set('content-type', 'application/json; charset=utf-8')
    this.send(JSON.stringify(body))
  }

  /** Sends a resource body with the default content type for its value. */
  send(body: unknown): void {
    if (this.finished) return
    if (body === undefined || body === null) {
      this.body = null
    } else if (typeof body === 'string') {
      if (!this.headers.has('content-type'))
        this.headers.set('content-type', 'text/html; charset=utf-8')
      this.body = body
    } else if (body instanceof Uint8Array) {
      if (!this.headers.has('content-type'))
        this.headers.set('content-type', 'application/octet-stream')
      this.body = Uint8Array.from(body)
    } else {
      this.json(body)
      return
    }
    this.end()
  }

  /** Completes the response and closes its stream if present. */
  end(chunk?: string | Uint8Array): void {
    if (this.finished) return
    if (chunk !== undefined) {
      if (this.stream) this.write(chunk)
      else this.body = typeof chunk === 'string' ? chunk : Uint8Array.from(chunk)
    }
    this.stream?.close()
    this.finished = true
    this.sent = true
  }

  /** Sets every supplied response header. */
  set(headers: Record<string, string>): void {
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
  }

  /** Replaces one outgoing header. */
  setHeader(name: string, value: string): void {
    this.headers.set(name, value)
  }

  /** Reads an outgoing header for middleware such as CORS. */
  getHeader(name: string): string | undefined {
    return this.headers.get(name) ?? undefined
  }

  /** Clears an outgoing header. */
  removeHeader(name: string): void {
    this.headers.delete(name)
  }

  /** Queues a cookie for serialization before finalizing the headers. */
  cookie(name: string, value: string, options: CookieOptions = {}): void {
    this.cookies.push(() => serializeCookie(name, value, options, this.request.cookieKey))
  }

  /** Expires a cookie using the same scope as the original cookie. */
  clearCookie(name: string, options: CookieOptions = {}): void {
    this.cookie(name, '', { ...options, maxAge: undefined, expires: new Date(1) })
  }

  /** Starts a streamed response. */
  flushHeaders(): void {
    if (this.sent) return
    this.body = new ReadableStream<Uint8Array>({
      start: (stream) => {
        this.stream = stream
      },
      cancel: () => {
        this.finished = true
        this.cancelStream()
      },
    })
    this.sent = true
  }

  /** Adds a chunk to the native stream and reports whether it can accept more data. */
  write(chunk: string | Uint8Array): boolean {
    if (this.finished) return false
    this.flushHeaders()
    this.stream?.enqueue(typeof chunk === 'string' ? text.encode(chunk) : Uint8Array.from(chunk))
    return (this.stream?.desiredSize ?? 0) > 0
  }

  /** Finalizes cookies and headers and constructs the Fetch response. */
  async toResponse(head: boolean): Promise<Response> {
    for (const cookie of await Promise.all(this.cookies.map((serialize) => serialize()))) {
      this.headers.append('set-cookie', cookie)
    }
    if (noBody.has(this.statusCode)) {
      this.headers.delete('content-type')
      if (this.statusCode !== 204 || this.headers.get('content-length') !== '0') {
        this.headers.delete('content-length')
      }
      return new Response(null, { headers: this.headers, status: this.statusCode })
    }
    if (typeof this.body === 'string' && !this.headers.has('content-length')) {
      this.headers.set('content-length', String(text.encode(this.body).byteLength))
    }
    return new Response(head ? null : this.body, { headers: this.headers, status: this.statusCode })
  }
}
