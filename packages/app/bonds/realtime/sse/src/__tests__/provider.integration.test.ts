/**
 * REAL-TRANSPORT integration tests — no mocked `fetch`, no fake stream.
 *
 * The unit suite (`provider.test.ts`) replaces EventSource with a
 * controllable fake and stubs `fetch`, so it can only validate OUR
 * assumptions about the wire. This file runs the provider against a real
 * HTTP server on an ephemeral loopback port that speaks the wire protocol of
 * `@molecule/api-realtime-sse` (the same frames, status codes and handshake
 * check), with real `fetch` POSTs and a real `text/event-stream` response,
 * and pins the consumer-visible lifecycle: join-before-connected, buffered
 * sends, deny-vs-teardown disambiguation, and reconnect-rejoin-resume after
 * a dropped stream.
 *
 * NOTE on the EventSource: Node has no global `EventSource` (CI pins Node
 * 22), so the stream is read by `FetchEventSource` below — a minimal
 * spec-following reader over a real `fetch` response body, injected through
 * the bond's own `eventSource` option. NOTE on the server: an app package
 * may not import `@molecule/api-*`, so the server side is the minimal
 * protocol implementation in this file, written from that bond's source.
 *
 * @module
 */

import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { ConnectionState } from '@molecule/app-realtime'

import { SseRequestError } from '../errors.js'
import { createSseProvider } from '../provider.js'
import type { SseConnection, SseEventListener, SseEventSource, SseMessageEvent } from '../types.js'

// ---------------------------------------------------------------------------
// EventSource over a real fetch stream
// ---------------------------------------------------------------------------

/**
 * A minimal EventSource: reads a real `text/event-stream` body, parses
 * `id:` / `event:` / `data:` frames per the SSE spec, skips `:` comments,
 * and fires a payload-less `error` when the stream fails or ends. It never
 * reconnects by itself — the bond closes it on the first error anyway.
 */
class FetchEventSource implements SseEventSource {
  private readonly listeners = new Map<string, Set<SseEventListener>>()
  private readonly controller = new AbortController()
  private lastEventId = ''

  constructor(url: string) {
    void this.read(url)
  }

  addEventListener(type: string, listener: SseEventListener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: SseEventListener): void {
    this.listeners.get(type)?.delete(listener)
  }

  close(): void {
    this.controller.abort()
  }

  private dispatch(type: string, event: SseMessageEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }

  private dispatchFrame(frame: string): void {
    let type = 'message'
    const data: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'event') type = value
      else if (field === 'data') data.push(value)
      else if (field === 'id') this.lastEventId = value
    }
    if (data.length === 0) return
    this.dispatch(type, { data: data.join('\n'), lastEventId: this.lastEventId })
  }

  private async read(url: string): Promise<void> {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'text/event-stream' },
        signal: this.controller.signal,
      })
      if (!response.ok || !response.body) {
        throw new Error(`Stream responded ${String(response.status)}`)
      }
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          this.dispatchFrame(buffer.slice(0, boundary))
          buffer = buffer.slice(boundary + 2)
          boundary = buffer.indexOf('\n\n')
        }
      }
      // The server ended the stream.
      this.dispatch('error', {})
    } catch (_error) {
      // close() aborts the read on purpose; anything else is a failed stream.
      if (!this.controller.signal.aborted) this.dispatch('error', {})
    }
  }
}

// ---------------------------------------------------------------------------
// Server — the wire protocol of @molecule/api-realtime-sse
// ---------------------------------------------------------------------------

/** One open stream on the test server. */
interface ServerClient {
  clientId: string
  response: ServerResponse
  token: string | undefined
  rooms: Set<string>
}

/** One POST the test server received. */
interface ReceivedPost {
  authorization: string | undefined
  body: { clientId?: string; event?: string; data?: unknown }
}

/**
 * Waits (bounded) until a condition becomes true.
 *
 * @param condition - Polled every 5ms.
 * @param label - Failure label.
 */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 800; i += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('@molecule/app-realtime-sse × REAL fetch + event stream ↔ REAL HTTP server', () => {
  let httpServer: HttpServer
  let url: string
  let clientCounter = 0
  const connections: SseConnection[] = []
  const clients = new Map<string, ServerClient>()
  /** Every subscribe request URL (path + query), in order. */
  const subscribes: string[] = []
  /** Every POST the server received, in order. */
  const posts: ReceivedPost[] = []
  /** Events broadcast with an id — what a resuming client may have missed. */
  const eventLog: Array<{ id: number; room: string; event: string; data: unknown }> = []

  /** Writes one frame exactly as the server bond's `writeSSE` does. */
  const writeSSE = (response: ServerResponse, event: string, data: unknown, id?: number): void => {
    const prefix = id === undefined ? '' : `id: ${String(id)}\n`
    response.write(`${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  const respondJson = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  }

  const sendPresence = (room: string): void => {
    const members = [...clients.values()].filter((client) => client.rooms.has(room))
    const presence = members.map((client) => ({ clientId: client.clientId }))
    for (const member of members) {
      writeSSE(member.response, 'molecule:presence', { room, presence })
    }
  }

  /** An app-level `broadcast(room, event, data, { id })`. */
  const broadcast = (room: string, event: string, data: unknown): void => {
    const id = eventLog.length + 1
    eventLog.push({ id, room, event, data })
    for (const client of clients.values()) {
      if (client.rooms.has(room)) writeSSE(client.response, event, data, id)
    }
  }

  /** Ends every open stream from the server side — a network blip or a deploy. */
  const dropStreams = (): void => {
    for (const client of [...clients.values()]) client.response.destroy()
  }

  const handleSubscribe = (
    request: IncomingMessage,
    response: ServerResponse,
    query: URL,
  ): void => {
    clientCounter += 1
    const client: ServerClient = {
      clientId: `client-${String(clientCounter)}`,
      response,
      token: query.searchParams.get('token') ?? undefined,
      rooms: new Set(),
    }
    clients.set(client.clientId, client)
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    writeSSE(response, 'connected', { clientId: client.clientId })
    response.write(': keepalive\n\n')

    // The app's onResume handler: replay what the client missed.
    const lastEventId = Number(query.searchParams.get('lastEventId') ?? Number.NaN)
    if (Number.isFinite(lastEventId)) {
      for (const entry of eventLog) {
        if (entry.id > lastEventId) writeSSE(response, entry.event, entry.data, entry.id)
      }
    }

    request.on('close', () => {
      clients.delete(client.clientId)
      for (const room of client.rooms) sendPresence(room)
    })
  }

  const handlePost = (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ReceivedPost['body']
      const authorization = request.headers.authorization
      posts.push({ authorization, body })

      if (typeof body.clientId !== 'string' || !body.clientId) {
        respondJson(response, 400, { error: 'Missing clientId' })
        return
      }
      const client = clients.get(body.clientId)
      // The server bond's `sameHandshake`: a POST must repeat the token the
      // stream was opened with, or the client id is treated as unknown.
      const sameHandshake =
        client?.token === undefined || authorization === `Bearer ${client.token}`
      if (!client || !sameHandshake) {
        respondJson(response, 404, { error: 'Unknown clientId' })
        return
      }

      const payload = (body.data ?? {}) as { room?: string; event?: string; data?: unknown }
      if (body.event === 'molecule:join') {
        if (!payload.room) {
          respondJson(response, 400, { error: 'Invalid join payload' })
          return
        }
        // Acked first; the verdict arrives on the stream.
        respondJson(response, 202, { ok: true })
        if (payload.room.startsWith('private') && client.token !== 'good') {
          writeSSE(client.response, 'molecule:join-denied', {
            room: payload.room,
            reason: 'members only',
          })
          return
        }
        client.rooms.add(payload.room)
        writeSSE(client.response, 'molecule:joined', { room: payload.room })
        sendPresence(payload.room)
        return
      }
      if (body.event === 'molecule:leave') {
        const room = payload.room ?? ''
        client.rooms.delete(room)
        writeSSE(client.response, 'molecule:left', { room })
        sendPresence(room)
        respondJson(response, 202, { ok: true })
        return
      }
      if (body.event === 'molecule:room-send') {
        const room = payload.room ?? ''
        if (!client.rooms.has(room)) {
          respondJson(response, 403, { error: `Not joined to room "${room}"` })
          return
        }
        // Relay to the room, like an app-level onMessage chat handler would.
        broadcast(room, payload.event ?? 'message', payload.data)
        respondJson(response, 200, { ok: true })
        return
      }
      respondJson(response, 200, { ok: true })
    })
  }

  beforeEach(async () => {
    clientCounter = 0
    clients.clear()
    subscribes.length = 0
    posts.length = 0
    eventLog.length = 0

    httpServer = createServer((request, response) => {
      const query = new URL(request.url ?? '/', 'http://localhost')
      if (query.pathname !== '/sse') {
        response.writeHead(404)
        response.end()
        return
      }
      if (request.method === 'GET') {
        subscribes.push(request.url ?? '')
        handleSubscribe(request, response, query)
        return
      }
      handlePost(request, response)
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    const port = typeof address === 'object' && address ? address.port : 0
    expect(port).toBeGreaterThan(0)
    url = `http://127.0.0.1:${String(port)}`
  })

  afterEach(async () => {
    for (const connection of connections.splice(0)) connection.disconnect()
    dropStreams()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
    })
  })

  /** Opens a connection through the bond, reading the stream with real fetch. */
  const connect = async (
    token: string,
    options: { reconnectDelay?: number; maxRetries?: number } = {},
    onError?: (error: Error) => void,
  ): Promise<SseConnection> => {
    const provider = createSseProvider({ eventSource: FetchEventSource, onError })
    const connection = await provider.connect(url, { auth: { token }, ...options })
    connections.push(connection)
    return connection
  }

  it('CONSUMER PROPERTY: joinRoom + send issued IMMEDIATELY (before the stream is up) are not lost — the realistic app-startup flow', async () => {
    const states: ConnectionState[] = []

    // Real UI code does all of this synchronously right after connect() —
    // long before the stream's handshake arrives.
    const connection = await connect('good')
    connection.onStateChange((state) => states.push(state))
    expect(connection.getState()).toBe('connecting')
    const joinPromise = connection.joinRoom('channel:general')
    connection.send('hello', { n: 1 }) // buffered while disconnected

    await joinPromise // resolves only on the server's real molecule:joined
    expect(connection.getState()).toBe('connected')
    expect(states).toContain('connected')
    expect(connection.getClientId()).toBe('client-1')

    // The subscribe carried the handshake auth as a query param.
    expect(subscribes).toEqual(['/sse?token=good'])

    // The buffered event was delivered to the real server, after the join.
    await waitFor(
      () => posts.some((post) => post.body.event === 'hello'),
      'buffered send to arrive at the server',
    )
    expect(posts.map((post) => post.body)).toEqual([
      { clientId: 'client-1', event: 'molecule:join', data: { room: 'channel:general' } },
      { clientId: 'client-1', event: 'hello', data: { n: 1 } },
    ])
    // Every POST repeated the handshake token — the server 404s without it.
    expect(posts.map((post) => post.authorization)).toEqual(['Bearer good', 'Bearer good'])

    // Presence arrived from the server and is queryable.
    await waitFor(
      () => connection.getPresence('channel:general').length === 1,
      'presence for the joined room',
    )
    expect(connection.getPresence('channel:general')).toEqual([{ clientId: 'client-1' }])

    // Room send round-trips: wrapped as molecule:room-send, relayed back.
    const chats: unknown[] = []
    connection.on('chat', (data) => chats.push(data))
    connection.sendTo('channel:general', 'chat', { text: 'yo' })
    await waitFor(() => chats.length === 1, 'room-send relay to come back')
    expect(chats[0]).toEqual({ text: 'yo' })
    expect(posts.at(-1)?.body).toEqual({
      clientId: 'client-1',
      event: 'molecule:room-send',
      data: { room: 'channel:general', event: 'chat', data: { text: 'yo' } },
    })
    expect(connection.getLastEventId()).toBe('1')

    // Reserved protocol events never leak into app-level handlers.
    const leaked: unknown[] = []
    connection.on('molecule:joined', (data) => leaked.push(data))
    await connection.joinRoom('channel:general') // already confirmed — instant
    expect(leaked).toEqual([])
  })

  it('two clients in one room see each other: presence and relayed events', async () => {
    const alice = await connect('good')
    const bob = await connect('good')
    await Promise.all([alice.joinRoom('channel:general'), bob.joinRoom('channel:general')])

    await waitFor(
      () => alice.getPresence('channel:general').length === 2,
      'alice to see both members',
    )
    const presenceRooms: string[] = []
    alice.onPresenceChange((_presence, roomId) => presenceRooms.push(roomId))

    const received: unknown[] = []
    bob.on('chat', (data) => received.push(data))
    alice.sendTo('channel:general', 'chat', { text: 'hi bob' })
    await waitFor(() => received.length === 1, "alice's message to reach bob")
    expect(received[0]).toEqual({ text: 'hi bob' })

    // Leaving stops that room's events and updates the other member's presence.
    await bob.leaveRoom('channel:general')
    await waitFor(() => alice.getPresence('channel:general').length === 1, 'alice to see bob leave')
    expect(presenceRooms).toContain('channel:general')
    alice.sendTo('channel:general', 'chat', { text: 'anyone?' })
    await waitFor(() => eventLog.length === 2, 'the second message to be broadcast')
    expect(received).toHaveLength(1)
  })

  it('FAILURE DISAMBIGUATION: a server denial (with its reason) reads differently from a local teardown', async () => {
    const connection = await connect('bad')

    // Server denied: the promise carries the SERVER's reason.
    await expect(connection.joinRoom('private:vip')).rejects.toThrow('members only')

    // Local teardown: a join pending at disconnect() names the teardown, so a
    // caller can tell "you lack permission" from "the connection went away".
    const pending = connection.joinRoom('private:other')
    connection.disconnect()
    await expect(pending).rejects.toThrow(
      'Connection disconnected before join for room "private:other" was confirmed',
    )
  })

  it('a room send before the join is confirmed is rejected by the server and reported', async () => {
    const errors: Error[] = []
    const connection = await connect('good', {}, (error) => errors.push(error))
    await waitFor(() => connection.isConnected(), 'the handshake')

    connection.sendTo('channel:general', 'chat', { text: 'too early' })
    await waitFor(() => errors.length === 1, 'the failed POST to be reported')

    expect(errors[0]).toBeInstanceOf(SseRequestError)
    expect(errors[0]).toMatchObject({
      operation: 'send',
      status: 403,
      code: 'Not joined to room "channel:general"',
    })
    // The stream is untouched by a failed POST.
    expect(connection.isConnected()).toBe(true)
  })

  it('CONSUMER PROPERTY: after a dropped stream the client reconnects, re-joins its rooms AND resumes from the last event id', async () => {
    const connection = await connect('good', { reconnectDelay: 40, maxRetries: 10 })
    await connection.joinRoom('channel:general')
    const chats: unknown[] = []
    connection.on('chat', (data) => chats.push(data))

    // One event with an id arrives before the drop.
    connection.sendTo('channel:general', 'chat', { text: 'before' })
    await waitFor(() => chats.length === 1, 'the first event')
    expect(connection.getLastEventId()).toBe('1')

    let reconnected = false
    connection.onReconnect(() => {
      reconnected = true
    })
    const states: ConnectionState[] = []
    connection.onStateChange((state) => states.push(state))

    // Drop the stream server-side (network blip, deploy drain)…
    dropStreams()
    await waitFor(() => connection.getState() === 'reconnecting', 'the client to notice the drop')
    // …and broadcast while the client is away.
    eventLog.push({ id: 2, room: 'channel:general', event: 'chat', data: { text: 'missed' } })

    await waitFor(() => reconnected, 'client to reconnect')
    expect(states).toEqual(['reconnecting', 'connected'])
    // A new stream is a new client id, and it asked to resume after event 1.
    expect(connection.getClientId()).toBe('client-2')
    expect(subscribes).toEqual(['/sse?token=good', '/sse?token=good&lastEventId=1'])

    // The missed event was replayed by the server's resume handler.
    await waitFor(() => chats.length === 2, 'the missed event to be replayed')
    expect(chats[1]).toEqual({ text: 'missed' })
    expect(connection.getLastEventId()).toBe('2')

    // The room was re-joined without any app code involved: a fresh
    // room-send still round-trips.
    await waitFor(
      () =>
        posts.some(
          (post) => post.body.clientId === 'client-2' && post.body.event === 'molecule:join',
        ),
      'the re-join POST with the new client id',
    )
    await waitFor(() => {
      if (chats.length < 3) connection.sendTo('channel:general', 'chat', { text: 'back' })
      return chats.length >= 3
    }, 'room-send after reconnect to round-trip')
    expect(chats[2]).toEqual({ text: 'back' })
  })

  it('gives up with a truthful state when the server is gone for good', async () => {
    const connection = await connect('good', { reconnectDelay: 10, maxRetries: 2 })
    await waitFor(() => connection.isConnected(), 'the handshake')
    const pending = connection.joinRoom('private:other')
    const states: ConnectionState[] = []
    connection.onStateChange((state) => states.push(state))

    dropStreams()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
    })

    await waitFor(() => connection.getState() === 'disconnected', 'the client to give up')
    expect(states).toEqual(['reconnecting', 'disconnected'])
    await expect(pending).rejects.toThrow()
    // Restart a listener so afterEach has a server to close.
    httpServer = createServer()
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  })
})
