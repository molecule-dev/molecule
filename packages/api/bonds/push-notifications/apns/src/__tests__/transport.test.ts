/**
 * Tests for the default `node:http2` APNs transport.
 *
 * `node:http2`'s `connect` is replaced by an in-memory fake session, so the transport's
 * pooling, ref/unref, timeout and error paths run without sockets or network.
 */

import { EventEmitter } from 'node:events'
import { constants } from 'node:http2'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const http2Mock = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('node:http2', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  connect: http2Mock.connect,
}))

import { createProvider } from '../provider.js'
import { APNS_DEFAULT_REQUEST_TIMEOUT_MS, createHttp2Transport } from '../transport.js'

/** In-memory stand-in for a `ClientHttp2Stream`. */
class FakeStream extends EventEmitter {
  rstCode: number | undefined
  written: string | undefined
  timeoutMs: number | undefined
  onTimeout: (() => void) | undefined
  readonly close = vi.fn((code?: number) => {
    this.rstCode = code
  })

  /**
   * Records the idle timeout the transport installs.
   *
   * @param ms - Timeout in milliseconds.
   * @param callback - Timeout handler.
   * @returns This stream.
   */
  setTimeout(ms: number, callback: () => void): this {
    this.timeoutMs = ms
    this.onTimeout = callback
    return this
  }

  /**
   * Records the request body the transport writes.
   *
   * @param body - Request body.
   * @returns This stream.
   */
  end(body?: string): this {
    this.written = body
    return this
  }

  /**
   * Plays back a full HTTP/2 response.
   *
   * @param status - The `:status` pseudo-header.
   * @param headers - Regular response headers.
   * @param body - Response body text.
   */
  respond(status: number, headers: Record<string, string | string[]> = {}, body = ''): void {
    this.emit('response', { ':status': status, ...headers })
    // One byte per chunk splits every multi-byte character, so the transport must join raw
    // bytes before decoding.
    for (const byte of Buffer.from(body, 'utf8')) this.emit('data', Buffer.from([byte]))
    this.emit('end')
    this.emit('close')
  }
}

/** In-memory stand-in for a `ClientHttp2Session`. */
class FakeSession extends EventEmitter {
  closed = false
  destroyed = false
  readonly streams: FakeStream[] = []
  readonly requestHeaders: Array<Record<string, string>> = []
  readonly ref = vi.fn()
  readonly unref = vi.fn()

  /**
   * Creates the fake session.
   *
   * @param origin - The origin passed to `connect()`.
   */
  constructor(readonly origin: string) {
    super()
  }

  /**
   * Opens a fake stream.
   *
   * @param headers - Request headers including pseudo-headers.
   * @returns The new stream.
   */
  request(headers: Record<string, string>): FakeStream {
    this.requestHeaders.push(headers)
    const stream = new FakeStream()
    this.streams.push(stream)
    return stream
  }

  /** Closes the fake session. */
  close(): void {
    this.closed = true
    this.emit('close')
  }
}

const init = {
  method: 'POST' as const,
  headers: { authorization: 'bearer jwt', 'apns-topic': 'com.example.app' },
  body: '{"aps":{"alert":{"title":"Hi"}}}',
}

describe('createHttp2Transport', () => {
  let sessions: FakeSession[]

  beforeEach(() => {
    vi.resetAllMocks()
    sessions = []
    http2Mock.connect.mockImplementation((origin: string) => {
      const session = new FakeSession(origin)
      sessions.push(session)
      return session
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('sends pseudo-headers, headers and body over HTTP/2 and resolves a Response', async () => {
    const transport = createHttp2Transport()
    const pending = transport.fetch('https://api.push.apple.com/3/device/abc?x=1', init)

    expect(http2Mock.connect).toHaveBeenCalledExactlyOnceWith('https://api.push.apple.com')
    const [session] = sessions
    expect(session.requestHeaders[0]).toEqual({
      ':method': 'POST',
      ':path': '/3/device/abc?x=1',
      authorization: 'bearer jwt',
      'apns-topic': 'com.example.app',
    })
    const [stream] = session.streams
    expect(stream.written).toBe(init.body)
    expect(stream.timeoutMs).toBe(APNS_DEFAULT_REQUEST_TIMEOUT_MS)

    stream.respond(400, { 'apns-id': 'id-1', 'x-multi': ['a', 'b'] }, '{"reason":"BadTopic é"}')
    const response = await pending

    expect(response.status).toBe(400)
    expect(response.headers.get('apns-id')).toBe('id-1')
    expect(response.headers.get('x-multi')).toBe('a, b')
    expect([...response.headers.keys()].sort()).toEqual(['apns-id', 'x-multi'])
    await expect(response.text()).resolves.toBe('{"reason":"BadTopic é"}')
  })

  it('holds the event loop only while a request is in flight', async () => {
    const transport = createHttp2Transport()
    const pending = transport.fetch('https://api.push.apple.com/3/device/abc', init)
    const [session] = sessions
    expect(session.unref).toHaveBeenCalledTimes(1)
    expect(session.ref).toHaveBeenCalledTimes(1)

    session.streams[0].respond(200)
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(session.unref).toHaveBeenCalledTimes(2)
  })

  it('reuses one session per origin for sequential and concurrent requests', async () => {
    const transport = createHttp2Transport()
    const first = transport.fetch('https://api.push.apple.com/3/device/a', init)
    const second = transport.fetch('https://api.push.apple.com/3/device/b', init)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].ref).toHaveBeenCalledTimes(2)

    sessions[0].streams[0].respond(200)
    await first
    expect(sessions[0].unref).toHaveBeenCalledTimes(1)
    sessions[0].streams[1].respond(200)
    await second
    expect(sessions[0].unref).toHaveBeenCalledTimes(2)

    const third = transport.fetch('https://api.push.apple.com/3/device/c', init)
    sessions[0].streams[2].respond(200)
    await third
    expect(sessions).toHaveLength(1)

    const other = transport.fetch('https://api.sandbox.push.apple.com/3/device/d', init)
    expect(sessions).toHaveLength(2)
    expect(sessions[1].origin).toBe('https://api.sandbox.push.apple.com')
    sessions[1].streams[0].respond(200)
    await other
  })

  it.each(['goaway', 'close'])('opens a new session after the old one emits %s', async (event) => {
    const transport = createHttp2Transport()
    const first = transport.fetch('https://api.push.apple.com/3/device/a', init)
    sessions[0].streams[0].respond(200)
    await first

    sessions[0].emit(event)
    const second = transport.fetch('https://api.push.apple.com/3/device/b', init)
    expect(sessions).toHaveLength(2)
    sessions[1].streams[0].respond(200)
    await second
  })

  it('absorbs an error on an idle session and reconnects on the next request', async () => {
    const transport = createHttp2Transport()
    const first = transport.fetch('https://api.push.apple.com/3/device/a', init)
    sessions[0].streams[0].respond(200)
    await first

    expect(() => sessions[0].emit('error', new Error('socket hang up'))).not.toThrow()
    const second = transport.fetch('https://api.push.apple.com/3/device/b', init)
    expect(sessions).toHaveLength(2)
    sessions[1].streams[0].respond(200)
    await second
  })

  it('does not reuse a destroyed session', async () => {
    const transport = createHttp2Transport()
    const first = transport.fetch('https://api.push.apple.com/3/device/a', init)
    sessions[0].streams[0].respond(200)
    await first
    sessions[0].destroyed = true

    const second = transport.fetch('https://api.push.apple.com/3/device/b', init)
    expect(sessions).toHaveLength(2)
    sessions[1].streams[0].respond(200)
    await second
  })

  it('rejects with the stream error and settles only once', async () => {
    const transport = createHttp2Transport()
    const pending = transport.fetch('https://api.push.apple.com/3/device/a', init)
    const [stream] = sessions[0].streams
    const failure = new Error('read ECONNRESET')

    stream.emit('error', failure)
    stream.emit('close')
    await expect(pending).rejects.toBe(failure)
    expect(sessions[0].unref).toHaveBeenCalledTimes(2)
  })

  it('cancels the stream and rejects when the request idles past the timeout', async () => {
    const transport = createHttp2Transport({ requestTimeoutMs: 1000 })
    const pending = transport.fetch('https://api.push.apple.com/3/device/a', init)
    const [stream] = sessions[0].streams
    expect(stream.timeoutMs).toBe(1000)

    stream.onTimeout?.()
    await expect(pending).rejects.toThrow('APNs request timed out after 1000 ms')
    expect(stream.close).toHaveBeenCalledWith(constants.NGHTTP2_CANCEL)
  })

  it('rejects when the stream closes before any response', async () => {
    const transport = createHttp2Transport()
    const pending = transport.fetch('https://api.push.apple.com/3/device/a', init)
    const [stream] = sessions[0].streams
    stream.rstCode = 7
    stream.emit('close')
    await expect(pending).rejects.toThrow('APNs HTTP/2 stream closed before a response (code 7)')
  })

  it('rejects when the stream ends without a :status', async () => {
    const transport = createHttp2Transport()
    const pending = transport.fetch('https://api.push.apple.com/3/device/a', init)
    sessions[0].streams[0].emit('end')
    await expect(pending).rejects.toThrow('without a valid response status')
  })

  it('rejects when the session refuses a new stream', async () => {
    const transport = createHttp2Transport()
    http2Mock.connect.mockImplementationOnce((origin: string) => {
      const session = new FakeSession(origin)
      session.request = () => {
        throw new Error('ERR_HTTP2_GOAWAY_SESSION')
      }
      sessions.push(session)
      return session
    })
    await expect(transport.fetch('https://api.push.apple.com/3/device/a', init)).rejects.toThrow(
      'ERR_HTTP2_GOAWAY_SESSION',
    )
    expect(sessions[0].unref).toHaveBeenCalledTimes(2)
  })

  it('rejects an invalid URL without connecting', async () => {
    const transport = createHttp2Transport()
    await expect(transport.fetch('not a url', init)).rejects.toThrow()
    expect(http2Mock.connect).not.toHaveBeenCalled()
  })

  it('close() closes every open session and the next request reconnects', async () => {
    const transport = createHttp2Transport()
    const first = transport.fetch('https://api.push.apple.com/3/device/a', init)
    sessions[0].streams[0].respond(200)
    await first

    transport.close()
    expect(sessions[0].closed).toBe(true)
    transport.close()

    const second = transport.fetch('https://api.push.apple.com/3/device/b', init)
    expect(sessions).toHaveLength(2)
    sessions[1].streams[0].respond(200)
    await second
  })

  it('is the provider default: sends over node:http2 and never touches the global (HTTP/1.1) fetch', async () => {
    const globalFetch = vi.fn()
    vi.stubGlobal('fetch', globalFetch)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { privateKey } = await import('node:crypto').then(({ generateKeyPairSync }) =>
      generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }),
    )
    vi.stubEnv('APNS_KEY_ID', 'ABC123DEFG')
    vi.stubEnv('APNS_TEAM_ID', 'DEF123GHIJ')
    vi.stubEnv('APNS_PRIVATE_KEY', privateKey)
    vi.stubEnv('APNS_BUNDLE_ID', 'com.example.app')
    vi.stubEnv('APNS_SANDBOX', 'true')

    const apns = createProvider({ requestTimeoutMs: 5000 })
    const pending = apns.send('abc123', { title: 'Hi' })

    expect(http2Mock.connect).toHaveBeenCalledExactlyOnceWith('https://api.sandbox.push.apple.com')
    const [session] = sessions
    expect(session.requestHeaders[0]).toMatchObject({
      ':method': 'POST',
      ':path': '/3/device/abc123',
      'apns-topic': 'com.example.app',
      'apns-push-type': 'alert',
      authorization: expect.stringMatching(/^bearer /),
    })
    expect(session.streams[0].timeoutMs).toBe(5000)
    session.streams[0].respond(200, { 'apns-id': 'uuid-1' })

    await expect(pending).resolves.toEqual({
      statusCode: 200,
      headers: { 'apns-id': 'uuid-1' },
      body: '',
    })
    expect(globalFetch).not.toHaveBeenCalled()

    apns.close()
    expect(session.closed).toBe(true)
  })
})
