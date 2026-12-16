import { describe, expect, it, vi } from 'vitest'

import {
  decodeSpriteLabels,
  encodeSpriteLabels,
  SPRITES_EXEC_MAX_TIMEOUT_MS,
  SPRITES_FS_WRITE_MAX_BYTES,
  SpritesApiError,
  SpritesV2Client,
} from '../client.js'
import { SPRITES_API_VERSION, type SpritesWebSocketCtor } from '../types.js'

/** Minimal fake WebSocket that records constructor URL, headers, and sent frames. */
class FakeWebSocket extends EventTarget {
  static lastUrl = ''
  static lastInit: unknown = undefined
  static instances: FakeWebSocket[] = []

  readyState = 0
  binaryType = 'blob'
  sent: Array<string | Uint8Array> = []
  closed = false

  constructor(url: string, init?: unknown) {
    super()
    FakeWebSocket.lastUrl = url
    FakeWebSocket.lastInit = init
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }

  emitMessage(data: string | ArrayBuffer | Uint8Array): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

describe('encodeSpriteLabels / decodeSpriteLabels', () => {
  it('encodes labels using colon syntax and sanitizes characters rejected by Sprites 2', () => {
    const encoded = encodeSpriteLabels({
      'mol-project': 'Proj_1/Alpha',
      '  ENV  ': 'Prod',
      'k.a': 'v_1',
    })
    expect(encoded).toEqual(['mol-project:proj_1-alpha', 'env:prod', 'k.a:v_1'])
    for (const entry of encoded) {
      expect(entry).not.toContain('=')
    }
    expect(decodeSpriteLabels(encoded)).toEqual({
      'mol-project': 'proj_1-alpha',
      env: 'prod',
      'k.a': 'v_1',
    })
  })

  it('deduplicates and caps at 64 labels', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 80; i++) many[`k${i}`] = `v${i}`
    expect(encodeSpriteLabels(many)).toHaveLength(64)
  })
})

describe('SpritesV2Client', () => {
  it('sends Bearer auth and Sprites-Api-Version header on every request', async () => {
    const seenHeaders: Record<string, string>[] = []
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return new Response(JSON.stringify({ name: 's1', status: 'running' }), { status: 200 })
    })

    const client = new SpritesV2Client({
      token: 'fm2_secret',
      baseUrl: 'https://api.sprites.test/',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const rec = await client.getSprite('s1')
    expect(rec.name).toBe('s1')
    expect(seenHeaders[0]).toMatchObject({
      Authorization: 'Bearer fm2_secret',
      'Sprites-Api-Version': SPRITES_API_VERSION,
    })
  })

  it('parses NDJSON streams for createSprite, startSprite, suspendSprite, and forkSprite', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input.toString()).pathname
      if (path === '/v1/sprites') {
        return new Response(
          [
            JSON.stringify({ type: 'progress', message: 'creating' }),
            JSON.stringify({
              type: 'sprite',
              sprite: { name: 'mol-a', status: 'running', url: 'https://mol-a.sprites.app' },
            }),
          ].join('\n') + '\n',
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        )
      }
      if (path === '/v1/sprites/mol-a/suspend') {
        return new Response(
          JSON.stringify({ type: 'sprite_suspended', status: 'suspended', mode: 'suspend' }) + '\n',
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        )
      }
      if (path === '/v1/sprites/mol-a/start') {
        return new Response(
          JSON.stringify({
            type: 'sprite_resumed',
            status: 'running',
            from: 'suspended',
            resumed: true,
          }) + '\n',
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        )
      }
      if (path === '/v1/sprites/mol-a/fork') {
        return new Response(
          [
            JSON.stringify({ type: 'info', data: 'forking' }),
            JSON.stringify({
              type: 'fork',
              sprite: { name: 'mol-b', status: 'stopped', fork_origin: { checkpoint_id: 'tpl' } },
            }),
          ].join('\n') + '\n',
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const created = await client.createSprite({ name: 'mol-a' })
    expect(created.name).toBe('mol-a')
    expect(created.url).toBe('https://mol-a.sprites.app')

    const suspended = await client.suspendSprite('mol-a')
    expect(suspended).toMatchObject({ status: 'suspended', mode: 'suspend' })

    const started = await client.startSprite('mol-a')
    expect(started).toEqual({ status: 'running', from: 'suspended', resumed: true })

    const forked = await client.forkSprite('mol-a', { id: 'tpl', new_sprite_name: 'mol-b' })
    expect(forked.name).toBe('mol-b')
    expect(forked.status).toBe('stopped')
  })

  it('turns HTTP errors (with Retry-After) and HTTP 200 in-stream NDJSON error events into SpritesApiError', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input.toString()).pathname
      if (path.endsWith('/rate')) {
        return new Response(
          JSON.stringify({
            error: { code: 'rate_limited', message: 'slow down', request_id: 'req-1' },
          }),
          { status: 429, headers: { 'retry-after': '12' } },
        )
      }
      return new Response(
        [
          JSON.stringify({ type: 'progress', message: 'working' }),
          JSON.stringify({
            type: 'error',
            error: {
              code: 'already_exists',
              message: 'sprite already exists',
              request_id: 'req-2',
            },
          }),
        ].join('\n'),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      )
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    await expect(client.getSprite('rate')).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof SpritesApiError &&
        err.statusCode === 429 &&
        err.code === 'rate_limited' &&
        err.requestId === 'req-1' &&
        err.retryAfterSeconds === 12
      )
    })

    await expect(client.createSprite({ name: 'dup' })).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof SpritesApiError &&
        err.statusCode === 200 &&
        err.code === 'already_exists' &&
        err.requestId === 'req-2'
      )
    })
  })

  it('streams exec and execBytes with per-chunk base64 decoding and clamps timeout_ms to 600s', async () => {
    let lastExecBody: Record<string, unknown> | undefined
    const binaryChunk1 = new Uint8Array([0x00, 0xff, 0x89, 0x50])
    const binaryChunk2 = new Uint8Array([0x4e, 0x47, 0x0d, 0x0a])

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      lastExecBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (lastExecBody.output_encoding === 'base64') {
        return new Response(
          [
            JSON.stringify({
              type: 'stdout',
              encoding: 'base64',
              data: Buffer.from(binaryChunk1).toString('base64'),
            }),
            JSON.stringify({
              type: 'stdout',
              encoding: 'base64',
              data: Buffer.from(binaryChunk2).toString('base64'),
            }),
            JSON.stringify({
              type: 'stderr',
              encoding: 'base64',
              data: Buffer.from('warn').toString('base64'),
            }),
            JSON.stringify({ type: 'exec', exit_status: 0 }),
          ].join('\n'),
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        )
      }
      return new Response(
        [
          JSON.stringify({ type: 'stdout', data: 'part1-' }),
          JSON.stringify({ type: 'stdout', data: 'part2' }),
          JSON.stringify({ type: 'stderr', data: 'err-line' }),
          JSON.stringify({ type: 'exec', exit_status: 7, truncated: true }),
        ].join('\n'),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      )
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const textRes = await client.exec('s1', { argv: ['echo', 'hi'], timeout_ms: 9_999_999 })
    expect(lastExecBody?.timeout_ms).toBe(SPRITES_EXEC_MAX_TIMEOUT_MS)
    expect(textRes).toEqual({
      stdout: 'part1-part2',
      stderr: 'err-line',
      exitCode: 7,
      truncated: true,
    })

    const binRes = await client.execBytes('s1', { argv: ['cat', '/img.png'] })
    expect(binRes.exitCode).toBe(0)
    expect(binRes.stderr).toBe('warn')
    expect(Array.from(binRes.stdout)).toEqual([...binaryChunk1, ...binaryChunk2])
  })

  it('execStreamBytes yields binary chunks and rejects on non-zero exit', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          [
            JSON.stringify({
              type: 'stdout',
              encoding: 'base64',
              data: Buffer.from('abc').toString('base64'),
            }),
            JSON.stringify({ type: 'exec', exit_status: 0 }),
          ].join('\n'),
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          [
            JSON.stringify({
              type: 'stderr',
              encoding: 'base64',
              data: Buffer.from('boom').toString('base64'),
            }),
            JSON.stringify({ type: 'exec', exit_status: 2 }),
          ].join('\n'),
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        ),
      )

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const chunks: Uint8Array[] = []
    for await (const c of client.execStreamBytes('s1', { argv: ['tar', '-cf', '-', '.'] })) {
      chunks.push(c)
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('abc')

    await expect(async () => {
      for await (const _c of client.execStreamBytes('s1', { argv: ['false'] })) {
        // drain
      }
    }).rejects.toThrow(/exit 2.*boom/)
  })

  it('writeFile sends octet-stream and refuses payloads above 16 MiB', async () => {
    let seenContentType = ''
    let seenUrl = ''
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = typeof input === 'string' ? input : input.toString()
      seenContentType = ((init?.headers ?? {}) as Record<string, string>)['Content-Type'] ?? ''
      return new Response(JSON.stringify({ path: '/a.bin', size: 3, mode: '0600' }), {
        status: 200,
      })
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
    })

    const res = await client.writeFile('s1', '/a.bin', new Uint8Array([1, 2, 3]), {
      mode: '0600',
      mkdirParents: true,
    })
    expect(res).toEqual({ path: '/a.bin', size: 3, mode: '0600' })
    expect(seenContentType).toBe('application/octet-stream')
    expect(seenUrl).toContain('path=%2Fa.bin')
    expect(seenUrl).toContain('mode=0600')

    const tooBig = new Uint8Array(SPRITES_FS_WRITE_MAX_BYTES + 1)
    await expect(client.writeFile('s1', '/huge', tooBig)).rejects.toSatisfy(
      (err: unknown) => err instanceof SpritesApiError && err.statusCode === 413,
    )
  })

  it('spawn handles both PTY (resize + killExecSession) and non-PTY multiplexed streams', async () => {
    FakeWebSocket.instances = []
    const killed: string[] = []
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      killed.push(new URL(typeof input === 'string' ? input : input.toString()).pathname)
      return new Response('{}', { status: 200 })
    })

    const client = new SpritesV2Client({
      token: 'tok',
      baseUrl: 'https://api.sprites.test',
      fetch: mockFetch as typeof globalThis.fetch,
      WebSocket: FakeWebSocket as unknown as SpritesWebSocketCtor,
    })

    // 1. PTY mode
    const ptyHandle = await client.spawn('s1', 'bash', {
      cwd: '/workspace',
      env: { TERM: 'xterm' },
      pty: { cols: 120, rows: 40 },
    })
    const ptyWs = FakeWebSocket.instances[0]
    expect(FakeWebSocket.lastUrl).toContain('wss://api.sprites.test/v1/sprites/s1/exec?')
    expect(FakeWebSocket.lastUrl).toContain('tty=true')
    expect(FakeWebSocket.lastUrl).toContain('cols=120')
    expect(FakeWebSocket.lastUrl).toContain('rows=40')
    expect(FakeWebSocket.lastUrl).toContain('dir=%2Fworkspace')

    const ptyOut: string[] = []
    let ptyClosed = false
    ptyHandle.onStdout((d) => ptyOut.push(d))
    ptyHandle.onClose(() => {
      ptyClosed = true
    })

    ptyWs.emitMessage(JSON.stringify({ type: 'session_info', session_id: 'sess-42' }))
    ptyWs.emitMessage(new TextEncoder().encode('hello pty').buffer)
    ptyHandle.write('ls\n')
    ptyHandle.resize?.({ cols: 80, rows: 24 })
    ptyHandle.kill()

    expect(ptyOut).toEqual(['hello pty'])
    expect(ptyClosed).toBe(true)
    expect(new TextDecoder().decode(ptyWs.sent[0] as Uint8Array)).toBe('ls\n')
    expect(ptyWs.sent[1]).toBe(JSON.stringify({ type: 'resize', rows: 24, cols: 80 }))
    expect(killed).toContain('/v1/sprites/s1/exec/sess-42/kill')

    // 2. Non-PTY mode (stream ID framing: 0=stdin, 1=stdout, 2=stderr, 3=exit)
    const pipeHandle = await client.spawn('s1', 'echo hi')
    const pipeWs = FakeWebSocket.instances[1]
    expect(pipeHandle.resize).toBeUndefined()

    const out: string[] = []
    const err: string[] = []
    let closed = false
    pipeHandle.onStdout((d) => out.push(d))
    pipeHandle.onStderr((d) => err.push(d))
    pipeHandle.onClose(() => {
      closed = true
    })

    pipeHandle.write('ping')
    expect(Array.from(pipeWs.sent[0] as Uint8Array)).toEqual([0, 112, 105, 110, 103])

    pipeWs.emitMessage(new Uint8Array([1, ...new TextEncoder().encode('out-msg')]).buffer)
    pipeWs.emitMessage(new Uint8Array([2, ...new TextEncoder().encode('err-msg')]).buffer)
    pipeWs.emitMessage(new Uint8Array([3, 0]).buffer)

    expect(out).toEqual(['out-msg'])
    expect(err).toEqual(['err-msg'])
    expect(closed).toBe(true)
  })
})
