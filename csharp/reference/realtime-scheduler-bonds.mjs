import { text as readStdin } from 'node:stream/consumers'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { WebSocket } from 'ws'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')
const { mode } = input

async function runRealtimeSse() {
  const { createProvider } = await import('@molecule/api-realtime-sse')
  const server = createServer()
  const provider = createProvider({ httpServer: server, path: '/sse' })

  provider.onJoinRequest(({ room, auth, headers }) => {
    if (room === 'boom') throw new Error('guard exploded')
    return room === 'public' && auth.token === 'ok' && headers['x-test'] === 'allow'
  })
  provider.onMessage((roomId, clientId, event, data) => {
    if (event === 'direct') void provider.sendTo(clientId, event, data)
    else void provider.broadcast(roomId, event, data)
  })

  // Managed room operations
  const operations = []
  async function runOp(op, ...args) {
    const row = { op, args }
    try {
      let result = await provider[op](...args)
      if (op === 'getPresence') result = result.map((p) => p.clientId)
      row.result = structuredClone(result ?? null)
    } catch (e) {
      row.error = e.message
    }
    operations.push(row)
  }
  await runOp('createRoom', 'alpha', { maxClients: 1, persistent: false, metadata: { k: 'v' } })
  await runOp('joinRoom', 'room_1', 'c1')
  await runOp('joinRoom', 'room_1', 'c2')
  await runOp('getPresence', 'room_1')
  await runOp('getRooms')
  await runOp('leaveRoom', 'room_1', 'c1')
  await runOp('getRooms')
  await runOp('createRoom', 'keep', { persistent: true })
  await runOp('joinRoom', 'room_2', 'c1')
  await runOp('leaveRoom', 'room_2', 'c1')
  await runOp('getRooms')
  for (const op of ['joinRoom', 'leaveRoom', 'getPresence', 'broadcast', 'sendTo']) {
    await runOp(op, 'missing', 'ev', {})
  }

  async function exercise(baseUrl) {
    const optRes = await fetch(baseUrl, { method: 'OPTIONS' })
    const optionsStatus = optRes.status
    const optionsAllowOrigin = optRes.headers.get('access-control-allow-origin')
    const putRes = await fetch(baseUrl, { method: 'PUT' })
    const putStatus = putRes.status

    const controller = new AbortController()
    const streamRes = await fetch(`${baseUrl}?room=public,private&token=ok`, {
      headers: { Accept: 'text/event-stream', Authorization: 'Bearer ok', 'X-Test': 'allow' },
      signal: controller.signal,
    })
    const events = []
    const reader = streamRes.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const readerLoop = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let sep = buf.indexOf('\n\n')
          while (sep !== -1) {
            const block = buf.slice(0, sep)
            buf = buf.slice(sep + 2)
            sep = buf.indexOf('\n\n')
            let ev = 'message'
            let data
            for (const line of block.split('\n')) {
              if (line.startsWith('event: ')) ev = line.slice(7)
              else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6))
            }
            if (data !== undefined) events.push({ event: ev, data })
          }
        }
      } catch {
        // expected on abort
      }
    })()

    const waitFor = async (pred) => {
      for (let i = 0; i < 600; i++) {
        const hit = events.find(pred)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 5))
      }
      throw new Error('Timed out waiting for SSE event. Got: ' + JSON.stringify(events))
    }

    try {
      const connected = await waitFor((e) => e.event === 'connected')
      const clientId = connected.data.clientId
      await waitFor((e) => e.event === 'molecule:joined' && e.data.room === 'public')
      await waitFor((e) => e.event === 'molecule:presence' && e.data.room === 'public')
      await waitFor((e) => e.event === 'molecule:join-denied' && e.data.room === 'private')

      const postJson = async (
        body,
        headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ok' },
      ) => {
        const r = await fetch(baseUrl, {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : JSON.stringify(body),
        })
        return { status: r.status, body: await r.json() }
      }

      const badJson = await postJson('{bad')
      const missingCid = await postJson({ event: 'x' })
      const unknownCid = await postJson({ clientId: 'ghost', event: 'x' })
      const wrongAuth = await postJson(
        { clientId, event: 'x' },
        { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      )
      const badEvent = await postJson({ clientId, event: 'bad\nevent' })
      const unknownReserved = await postJson({ clientId, event: 'molecule:future', data: {} })
      const badJoin = await postJson({ clientId, event: 'molecule:join', data: {} })
      const notJoined = await postJson({
        clientId,
        event: 'molecule:room-send',
        data: { room: 'other', event: 'hi', data: 1 },
      })

      const boomJoin = await postJson({ clientId, event: 'molecule:join', data: { room: 'boom' } })
      await waitFor((e) => e.event === 'molecule:join-denied' && e.data.room === 'boom')

      const roomSend = await postJson({
        clientId,
        event: 'molecule:room-send',
        data: { room: 'public', event: 'chat', data: { n: 1 } },
      })
      await waitFor((e) => e.event === 'chat')

      const directSend = await postJson({ clientId, event: 'direct', room: 'public', data: 42 })
      await waitFor((e) => e.event === 'direct')

      const leaveRes = await postJson({
        clientId,
        event: 'molecule:leave',
        data: { room: 'public' },
      })
      await waitFor((e) => e.event === 'molecule:left' && e.data.room === 'public')

      const normalizedEvents = events.map((e) => {
        if (e.event === 'connected')
          return {
            event: 'connected',
            hasId: typeof e.data.clientId === 'string' && e.data.clientId.length > 0,
          }
        if (e.event === 'molecule:presence') {
          return {
            event: e.event,
            data: {
              room: e.data.room,
              count: e.data.presence.length,
              selfPresent: e.data.presence.some((p) => p.clientId === clientId),
            },
          }
        }
        return e
      })

      return {
        optionsStatus,
        optionsAllowOrigin,
        putStatus,
        contentType: streamRes.headers.get('content-type'),
        badJson,
        missingCid,
        unknownCid,
        wrongAuth,
        badEvent,
        unknownReserved,
        badJoin,
        notJoined,
        boomJoin,
        roomSend,
        directSend,
        leaveRes,
        normalizedEvents,
      }
    } finally {
      controller.abort()
      await readerLoop
    }
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const jsBase = `http://127.0.0.1:${server.address().port}/sse`

  try {
    const expected = await exercise(jsBase)
    const actual = input.endpoint ? await exercise(input.endpoint) : null
    console.log(JSON.stringify({ expected, actual, operations }))
  } finally {
    await provider.close()
    server.closeAllConnections?.()
    server.close()
  }
}

async function runRealtimeSocketIo() {
  const { createProvider } = await import('@molecule/api-realtime-socketio')
  const server = createServer()
  const provider = createProvider({ deferAttach: true })
  provider.attachHttpServer(server)

  provider.onJoinRequest(({ room, auth, headers }) => {
    if (room === 'error') throw new Error('boom')
    return room !== 'private' && auth.ticket === 'ok' && headers['x-test'] === 'allow'
  })
  provider.onMessage((roomId, clientId, event, data) => {
    if (event === 'direct') void provider.sendTo(clientId, event, data)
    else void provider.broadcast(roomId, event, data)
  })

  // Managed room operations (note: Socket.IO broadcast on missing room does NOT throw!)
  const operations = []
  async function runOp(op, ...args) {
    const row = { op, args }
    try {
      let result = await provider[op](...args)
      if (op === 'getPresence') result = result.map((p) => p.clientId)
      row.result = structuredClone(result ?? null)
    } catch (e) {
      row.error = e.message
    }
    operations.push(row)
  }
  await runOp('createRoom', 'lobby', { maxClients: 1, persistent: false, metadata: { tag: 'sio' } })
  await runOp('joinRoom', 'room_1', 'c1')
  await runOp('joinRoom', 'room_1', 'c1') // idempotent BEFORE maxClients check in socketio!
  await runOp('joinRoom', 'room_1', 'c2')
  await runOp('getPresence', 'room_1')
  await runOp('getRooms')
  await runOp('broadcast', 'missing-room', 'noop', { x: 1 }) // always safe in socketio!
  await runOp('leaveRoom', 'room_1', 'c1')
  await runOp('getRooms')
  for (const op of ['joinRoom', 'leaveRoom', 'getPresence', 'sendTo']) {
    await runOp(op, 'missing', 'c1', {})
  }

  async function openSio(wsUrl, auth) {
    const ws = new WebSocket(wsUrl, { headers: { 'X-Test': 'allow' } })
    const rawQueue = []
    const waiters = []
    ws.on('message', (buf) => {
      const text = buf.toString()
      if (text === '2') {
        ws.send('3')
        return
      }
      if (waiters.length) waiters.shift()(text)
      else rawQueue.push(text)
    })
    await once(ws, 'open')
    const nextRaw = () =>
      rawQueue.length
        ? Promise.resolve(rawQueue.shift())
        : new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('sio read timeout')), 5000)
            waiters.push((v) => {
              clearTimeout(t)
              resolve(v)
            })
          })

    const openPkt = await nextRaw()
    if (!openPkt.startsWith('0{')) throw new Error('Expected EIO OPEN, got ' + openPkt)
    ws.send('40' + (auth ? JSON.stringify(auth) : ''))
    const connPkt = await nextRaw()
    if (!connPkt.startsWith('40{')) throw new Error('Expected SIO CONNECT ACK, got ' + connPkt)
    const { sid } = JSON.parse(connPkt.slice(2))

    return {
      ws,
      sid,
      emit(event, data) {
        ws.send('42' + JSON.stringify([event, data]))
      },
      async readEvent() {
        for (;;) {
          const pkt = await nextRaw()
          if (pkt.startsWith('42')) {
            const [event, data] = JSON.parse(pkt.slice(2))
            return { event, data }
          }
        }
      },
      close() {
        ws.terminate()
      },
    }
  }

  async function exercise(wsUrl) {
    const ids = new Map()
    const norm = (frame) => {
      if (frame.event === 'molecule:presence') {
        return {
          event: frame.event,
          data: {
            room: frame.data.room,
            presence: frame.data.presence.map((p) => {
              if (!ids.has(p.clientId)) ids.set(p.clientId, ids.size + 1)
              return { clientId: ids.get(p.clientId) }
            }),
          },
        }
      }
      return frame
    }

    const a = await openSio(wsUrl, { ticket: 'ok' })
    const b = await openSio(wsUrl, { ticket: 'ok' })
    const frames = []
    try {
      for (const room of ['', 'private', 'error', 'public']) {
        a.emit('molecule:join', { room })
        frames.push(norm(await a.readEvent()))
      }
      // presence after a joined public
      frames.push(norm(await a.readEvent()))
      // idempotent rejoin (joined ack only, no duplicate presence)
      a.emit('molecule:join', { room: 'public' })
      frames.push(norm(await a.readEvent()))

      // b cannot room-send before joining
      b.emit('molecule:room-send', { room: 'public', event: 'intruder', data: 0 })
      b.emit('molecule:join', { room: 'public' })
      frames.push(norm(await b.readEvent())) // joined
      frames.push(norm(await b.readEvent())) // presence
      frames.push(norm(await a.readEvent())) // presence

      a.emit('molecule:room-send', { room: 'public', event: 'changed', data: { seq: 1 } })
      frames.push(norm(await a.readEvent()))
      frames.push(norm(await b.readEvent()))

      a.emit('direct', 99)
      frames.push(norm(await a.readEvent()))

      b.emit('molecule:leave', { room: 'public' })
      frames.push(norm(await b.readEvent())) // left
      frames.push(norm(await a.readEvent())) // presence

      return frames
    } finally {
      a.close()
      b.close()
    }
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const jsWsUrl = `ws://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=websocket`

  try {
    const expected = await exercise(jsWsUrl)
    const actual = input.endpoint ? await exercise(input.endpoint) : null
    console.log(JSON.stringify({ expected, actual, operations }))
  } finally {
    await provider.close()
    server.closeAllConnections?.()
    server.close()
  }
}

async function runRealtimeYjs() {
  const { createProvider, clientIdToAwarenessId, YJS_UPDATE_EVENT, YJS_AWARENESS_EVENT } =
    await import('@molecule/api-realtime-yjs')
  const Y = await import('yjs')
  const { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } =
    await import('y-protocols/awareness')

  if (input.verifySnapshot) {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Buffer.from(input.verifySnapshot.docUpdateBase64, 'base64'))
    const awDoc = new Y.Doc()
    const aw = new Awareness(awDoc)
    applyAwarenessUpdate(aw, Buffer.from(input.verifySnapshot.awBeforeBase64, 'base64'), 'test')
    const countBefore = [...aw.getStates().keys()].filter((id) => id !== aw.clientID).length
    applyAwarenessUpdate(aw, Buffer.from(input.verifySnapshot.awRemovalBase64, 'base64'), 'test')
    const countAfter = [...aw.getStates().keys()].filter((id) => id !== aw.clientID).length
    aw.destroy()
    awDoc.destroy()
    doc.destroy()
    console.log(
      JSON.stringify({
        text: doc.getText('content').toString(),
        meta: doc.getMap('meta').toJSON(),
        countBefore,
        countAfter,
      }),
    )
    return
  }

  const hashes = ['alice', 'bob', 'user:123', String.fromCodePoint(0x03b1, 0x03b2, 0x03b3)].map(
    clientIdToAwarenessId,
  )

  // Produce real Yjs binary updates from two independent client Y.Docs
  const docA = new Y.Doc()
  docA.getText('content').insert(0, 'hello')
  docA.getMap('meta').set('v', 1)
  const updateA = Y.encodeStateAsUpdate(docA)

  const docB = new Y.Doc()
  Y.applyUpdate(docB, updateA)
  const svBeforeB = Y.encodeStateVector(docB)
  docB.getText('content').insert(5, ' world')
  docB.getMap('meta').set('b', true)
  const updateB = Y.encodeStateAsUpdate(docB, svBeforeB)

  const awA = new Awareness(docA)
  awA.setLocalState({ user: 'alice', cursor: 5 })
  const awUpdateA = encodeAwarenessUpdate(awA, [awA.clientID])

  const awB = new Awareness(docB)
  awB.setLocalState({ user: 'bob', cursor: 9 })
  const awUpdateB = encodeAwarenessUpdate(awB, [awB.clientID])

  const sent = []
  const connections = []
  const disconnections = []
  const appMessages = []
  const provider = createProvider({ transport: { send: (m) => sent.push(m) } })
  provider.onConnection((cid) => connections.push(cid))
  provider.onDisconnection((cid, reason) => disconnections.push({ cid, reason }))
  provider.onMessage((roomId, cid, ev, data) => appMessages.push({ roomId, cid, ev, data }))

  const room = await provider.createRoom('collab', {
    maxClients: 2,
    persistent: true,
    metadata: { kind: 'doc' },
  })
  await provider.joinRoom(room.id, 'alice')
  const aliceJoinEvents = sent.splice(0).map((m) => ({
    roomId: m.roomId,
    clientId: m.clientId,
    event: m.event,
    isBinary: m.data instanceof Uint8Array,
  }))

  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: YJS_UPDATE_EVENT,
    data: updateA,
  })
  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: YJS_AWARENESS_EVENT,
    data: awUpdateA,
  })
  sent.length = 0

  // Bob joins: should receive BOTH yjs:update snapshot AND yjs:awareness snapshot!
  await provider.joinRoom(room.id, 'bob')
  const bobJoinEvents = sent.splice(0).map((m) => ({
    roomId: m.roomId,
    clientId: m.clientId,
    event: m.event,
    isBinary: m.data instanceof Uint8Array,
  }))

  // Room full check
  let fullError = null
  try {
    await provider.joinRoom(room.id, 'charlie')
  } catch (e) {
    fullError = e.message
  }

  provider.applyInbound({
    roomId: room.id,
    clientId: 'bob',
    event: YJS_UPDATE_EVENT,
    data: updateB,
  })
  const afterBobUpdateRelays = sent
    .splice(0)
    .map((m) => ({ roomId: m.roomId, clientId: m.clientId, event: m.event }))
  provider.applyInbound({
    roomId: room.id,
    clientId: 'bob',
    event: YJS_AWARENESS_EVENT,
    data: awUpdateB,
  })
  sent.length = 0

  const presenceBeforeLeave = (await provider.getPresence(room.id)).map((p) => ({
    clientId: p.clientId,
    awareness: p.metadata?.awareness ?? null,
  }))

  // App-level inbound & broadcast & invalid binary payload error
  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: 'chat:msg',
    data: { text: 'yo' },
  })
  await provider.broadcast(room.id, 'cursor:ping', { x: 3 })
  const broadcastRelays = sent
    .splice(0)
    .map((m) => ({ roomId: m.roomId, clientId: m.clientId, event: m.event, data: m.data }))

  let nonBinaryError = null
  try {
    await provider.broadcast(room.id, YJS_UPDATE_EVENT, 'not-uint8array')
  } catch (e) {
    nonBinaryError = e.message
  }

  await provider.sendTo('bob', 'dm', { hi: 1 })
  const sendToRelays = sent
    .splice(0)
    .map((m) => ({ roomId: m.roomId, clientId: m.clientId, event: m.event, data: m.data }))
  let sendMissingError = null
  try {
    await provider.sendTo('nobody', 'dm', {})
  } catch (e) {
    sendMissingError = e.message
  }

  // Alice leaves -> removal awareness update broadcast to bob
  await provider.leaveRoom(room.id, 'alice')
  const leaveRelays = sent.splice(0).map((m) => ({
    roomId: m.roomId,
    clientId: m.clientId,
    event: m.event,
    isBinary: m.data instanceof Uint8Array,
  }))
  const presenceAfterLeave = (await provider.getPresence(room.id)).map((p) => ({
    clientId: p.clientId,
    awareness: p.metadata?.awareness ?? null,
  }))

  const finalText = provider.getDoc(room.id).getText('content').toString()
  const finalMeta = provider.getDoc(room.id).getMap('meta').toJSON()

  await provider.close()
  awA.destroy()
  awB.destroy()
  docA.destroy()
  docB.destroy()

  console.log(
    JSON.stringify({
      hashes,
      inputs: {
        updateA: Buffer.from(updateA).toString('base64'),
        updateB: Buffer.from(updateB).toString('base64'),
        awUpdateA: Buffer.from(awUpdateA).toString('base64'),
        awUpdateB: Buffer.from(awUpdateB).toString('base64'),
      },
      expected: {
        roomId: room.id,
        aliceJoinEvents,
        bobJoinEvents,
        fullError,
        afterBobUpdateRelays,
        presenceBeforeLeave,
        appMessages,
        broadcastRelays,
        nonBinaryError,
        sendToRelays,
        sendMissingError,
        leaveRelays,
        presenceAfterLeave,
        finalText,
        finalMeta,
        connections,
        disconnections,
      },
    }),
  )
}

async function runCronBullMq() {
  const bullState = { queues: [], workers: [] }
  globalThis.__molBullState = bullState

  registerHooks({
    resolve(specifier, ctx, next) {
      if (specifier === 'bullmq') return { url: 'mol-stub://bullmq', shortCircuit: true }
      return next(specifier, ctx)
    },
    load(url, ctx, next) {
      if (url === 'mol-stub://bullmq') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const state = globalThis.__molBullState;
            export class Queue {
              constructor(name, opts) {
                this.name = name;
                this.opts = opts;
                this.schedulers = new Map();
                this.store = new Map();
                this.listeners = new Map();
                this.closed = false;
                this.client = Promise.resolve({
                  get: async (k) => this.store.get(k) ?? null,
                  set: async (k, v) => { this.store.set(k, String(v)); return 'OK'; },
                  del: async (...ks) => { let n = 0; for (const k of ks) if (this.store.delete(k)) n++; return n; },
                });
                state.queues.push(this);
              }
              async upsertJobScheduler(id, repeat) {
                this.schedulers.set(id, { id, repeat, next: 1772618460000 });
                return { id };
              }
              async getJobScheduler(id) { return this.schedulers.get(id); }
              async removeJobScheduler(id) { return this.schedulers.delete(id); }
              on(ev, fn) { this.listeners.set(ev, fn); }
              async close() { this.closed = true; }
            }
            export class Worker {
              constructor(name, processor, opts) {
                this.name = name;
                this.processor = processor;
                this.opts = opts;
                this.listeners = new Map();
                this.closed = false;
                state.workers.push(this);
              }
              on(ev, fn) { this.listeners.set(ev, fn); }
              async close() { this.closed = true; }
            }
          `,
        }
      }
      return next(url, ctx)
    },
  })

  const { bond } = await import('@molecule/api-bond')
  const logs = []
  bond('logger', {
    trace() {},
    debug() {},
    info() {},
    warn(msg) {
      logs.push({ level: 'warn', msg })
    },
    error(msg, meta) {
      logs.push({ level: 'error', msg, meta })
    },
  })

  const { createProvider } = await import('@molecule/api-cron-bullmq')

  // Connection + TLS resolution cases
  const connConfigs = [
    { host: 'localhost', port: 6379 },
    { host: 'h', port: 6379, tls: true },
    { host: 'h', port: 6379, tls: false },
    {
      host: 'redis.internal',
      port: 6380,
      tls: { rejectUnauthorized: false, servername: 'redis.internal' },
    },
    { url: 'rediss://redis.example.com:6380' },
    { host: 'ignored', url: 'redis://account:secret-val@redis.internal:6380/4' },
    { url: 'rediss://redis.internal:6380', tls: { ca: 'ROOT_CA' } },
  ]
  const resolvedConns = []
  for (const conn of connConfigs) {
    const p = createProvider({ connection: conn })
    const q = bullState.queues.at(-1)
    resolvedConns.push({
      host: q.opts.connection.host,
      port: q.opts.connection.port,
      username: q.opts.connection.username ?? null,
      password: q.opts.connection.password ?? null,
      db: q.opts.connection.db ?? null,
      useTls: q.opts.connection.tls !== undefined,
    })
    await p.close()
  }

  let badUrlError = null
  try {
    createProvider({ connection: { url: 'http://bad-scheme:6379' } })
  } catch (e) {
    badUrlError = e.message
  }

  // Full lifecycle
  const onErrors = []
  const provider = createProvider({
    connection: { url: 'redis://user:top-secret-pw@redis.internal:6380/2' },
    queueName: 'app-cron',
    timezone: 'UTC',
    onError: (e) => onErrors.push(e.message),
  })
  const queue = bullState.queues.at(-1)
  const worker = bullState.workers.at(-1)

  worker.listeners.get('error')(new Error('top-secret-pw connection refused'))
  const errorLogLeakedSecret = JSON.stringify(logs).includes('top-secret-pw')

  let initRuns = 0
  const jobId = await provider.schedule(
    'cleanup',
    '0 3 * * *',
    async () => {
      initRuns++
    },
    { runOnInit: true, maxRuns: 5 },
  )
  const listAfterInit = (await provider.list()).map((j) => ({
    id: j.id,
    name: j.name,
    cron: j.cron,
    status: j.status,
    runCount: j.runCount,
    hasLastRun: Boolean(j.lastRun),
    hasNextRun: Boolean(j.nextRun),
  }))

  await worker.processor({ name: 'cleanup' })
  await provider.pause('cleanup')
  const pauseKeyStored = queue.store.get('app-cron:cron-paused:cleanup') ?? null
  await worker.processor({ name: 'cleanup' }) // skipped while paused!
  const listWhilePaused = (await provider.list()).map((j) => ({
    status: j.status,
    runCount: j.runCount,
    hasNextRun: j.nextRun !== undefined,
  }))

  await provider.resume('cleanup')
  const pauseKeyAfterResume = queue.store.get('app-cron:cron-paused:cleanup') ?? null
  await provider.runNow('cleanup')
  const listAfterRunNow = (await provider.list()).map((j) => ({
    status: j.status,
    runCount: j.runCount,
  }))

  // Failing tick throws sanitized error
  await provider.schedule('flaky', '* * * * *', async () => {
    throw new Error('private-db-dsn')
  })
  let workerThrowMsg = null
  try {
    await worker.processor({ name: 'flaky' })
  } catch (e) {
    workerThrowMsg = e.message
  }

  // Cancel orphan job that only exists in Redis
  queue.schedulers.set('orphan', { id: 'orphan', repeat: { pattern: '* * * * *' } })
  await provider.cancel('orphan')
  const orphanRemoved = !queue.schedulers.has('orphan')

  const notFoundErrors = {}
  for (const op of ['cancel', 'pause', 'resume', 'runNow']) {
    try {
      await provider[op]('ghost')
      notFoundErrors[op] = null
    } catch (e) {
      notFoundErrors[op] = e.message
    }
  }

  await provider.cancel('cleanup')
  await provider.cancel('flaky')
  await provider.close()

  console.log(
    JSON.stringify({
      resolvedConns,
      badUrlError,
      onErrors,
      errorLogLeakedSecret,
      jobId,
      initRuns,
      listAfterInit,
      pauseKeyStored,
      listWhilePaused,
      pauseKeyAfterResume,
      listAfterRunNow,
      workerThrowMsg,
      orphanRemoved,
      notFoundErrors,
      closedBoth: queue.closed && worker.closed,
    }),
  )
}

async function runSchedulerPostgresql() {
  const { createProvider, advisoryKeyForTask, createPostgresTaskRunLock } =
    await import('@molecule/api-scheduler-postgresql')

  const keySamples = [
    '',
    'a',
    'cleanup',
    'billing',
    'nightly-sweep',
    String.fromCodePoint(0x00fc) + 'ber-task',
  ].map((name) => ({
    name,
    key: advisoryKeyForTask(name),
  }))

  const makeClient = (locked, failFirst = false) => {
    const queries = []
    let ended = 0
    let failed = false
    return {
      queries,
      get ended() {
        return ended
      },
      async query(sql, params) {
        queries.push({ sql, params })
        if (failFirst && !failed) {
          failed = true
          throw new Error('connection terminated')
        }
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked }] }
        return { rows: [] }
      },
      async connect() {},
      async end() {
        ended++
      },
      on() {},
    }
  }

  // 1. Lock acquired -> run -> unlock
  const c1 = makeClient(true)
  const lock1 = createPostgresTaskRunLock({
    connectionString: 'postgres://example/db',
    lockClassId: 9,
    connect: async () => c1,
  })
  let ran1 = 0
  const ok1 = await lock1.runExclusive('cleanup', async () => {
    ran1++
  })
  await lock1.close()
  const okAfterClose = await lock1.runExclusive('cleanup', async () => {
    ran1++
  })

  // 2. Lock held elsewhere -> skip without unlock
  const c2 = makeClient(false)
  const lock2 = createPostgresTaskRunLock({
    connectionString: 'postgres://example/db',
    connect: async () => c2,
  })
  let ran2 = 0
  const ok2 = await lock2.runExclusive('cleanup', async () => {
    ran2++
  })
  await lock2.close()

  // 3. Lock query error: default skip vs runUncoordinatedOnLockError
  const c3 = makeClient(true, true)
  const lock3 = createPostgresTaskRunLock({
    connectionString: 'postgres://example/db',
    connect: async () => c3,
  })
  const ok3 = await lock3.runExclusive('cleanup', async () => {})
  await lock3.close()

  const c4 = makeClient(true, true)
  const lock4 = createPostgresTaskRunLock({
    connectionString: 'postgres://example/db',
    runUncoordinatedOnLockError: true,
    connect: async () => c4,
  })
  let ran4 = 0
  const ok4 = await lock4.runExclusive('cleanup', async () => {
    ran4++
  })
  await lock4.close()

  // 4. Handler throws -> still unlocks & rethrows
  const c5 = makeClient(true)
  const lock5 = createPostgresTaskRunLock({
    connectionString: 'postgres://example/db',
    connect: async () => c5,
  })
  let throwMsg = null
  try {
    await lock5.runExclusive('cleanup', async () => {
      throw new Error('boom')
    })
  } catch (e) {
    throwMsg = e.message
  }
  await lock5.close()

  // 5. Validation errors + provider with custom lock
  let badStaggerError = null
  try {
    createProvider({ staggerMs: -1 })
  } catch (e) {
    badStaggerError = e.message
  }

  let allowRun = false
  let holdSeen = null
  let lockClosed = 0
  const sched = createProvider({
    staggerMs: 0,
    lock: {
      async runExclusive(_name, fn, opts) {
        holdSeen = opts?.holdMs ?? null
        if (!allowRun) return false
        await fn()
        return true
      },
      async close() {
        lockClosed++
      },
    },
  })

  let badIntervalError = null
  try {
    sched.schedule({ name: 'bad', intervalMs: 0, handler: async () => {} })
  } catch (e) {
    badIntervalError = e.message
  }

  let taskCalls = 0
  sched.schedule({
    name: 'job',
    intervalMs: 100,
    handler: async () => {
      taskCalls++
      if (taskCalls === 2) throw new Error('task-fail')
    },
  })
  sched.start()
  await new Promise((r) => setTimeout(r, 35))
  const statusWhenSkipped = sched.getStatus('job')
  allowRun = true
  await new Promise((r) => setTimeout(r, 125))
  const statusAfterWin = sched.getStatus('job')
  await new Promise((r) => setTimeout(r, 110))
  const statusAfterFail = sched.getStatus('job')
  const unscheduled = [sched.unschedule('job'), sched.unschedule('job')]
  sched.stop()
  await new Promise((r) => setTimeout(r, 20))

  console.log(
    JSON.stringify({
      keySamples,
      ok1,
      ran1,
      c1Queries: c1.queries,
      c1Ended: c1.ended,
      okAfterClose,
      ok2,
      ran2,
      c2Unlocked: c2.queries.some((q) => q.sql.includes('pg_advisory_unlock')),
      ok3,
      ok4,
      ran4,
      throwMsg,
      c5Unlocked: c5.queries.some((q) => q.sql.includes('pg_advisory_unlock')),
      badStaggerError,
      badIntervalError,
      holdSeen,
      skippedTotalRuns: statusWhenSkipped.totalRuns,
      skippedLastRunAt: statusWhenSkipped.lastRunAt,
      wonTotalRuns: statusAfterWin.totalRuns >= 1,
      wonHasLastSuccess: statusAfterWin.lastSuccessAt !== null,
      failTotalFailures: statusAfterFail.totalFailures >= 1,
      failLastError: statusAfterFail.lastError,
      unscheduled,
      lockClosed: lockClosed >= 1,
    }),
  )
}

async function runInstanceLeadershipPostgresql() {
  const { bond } = await import('@molecule/api-bond')
  bond('logger', {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  })
  const { createProvider, createPostgresLockFactory, PgLeaderLockSession } =
    await import('@molecule/api-instance-leadership-postgresql')

  // Missing DATABASE_URL error
  const prevDbUrl = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  let missingUrlError = null
  try {
    const f = createPostgresLockFactory({ lockId: 42 })
    await f()
  } catch (e) {
    missingUrlError = e.message
  } finally {
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl
  }

  // PgLeaderLockSession SQL contract
  const makeFakeClient = (locked) => {
    const queries = []
    let ended = 0
    let lostFn = null
    return {
      queries,
      get ended() {
        return ended
      },
      async query(cfg) {
        const text = typeof cfg === 'string' ? cfg : cfg.text
        const values = typeof cfg === 'string' ? undefined : cfg.values
        const timeout = typeof cfg === 'string' ? undefined : cfg.query_timeout
        queries.push({ text, values: values ?? null, timeout: timeout ?? null })
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked }] }
        return { rows: [] }
      },
      async end() {
        ended++
      },
      on(ev, fn) {
        if (ev === 'error' || ev === 'end') lostFn = fn
      },
      emitLost() {
        lostFn?.()
      },
    }
  }

  const cLeader = makeFakeClient(true)
  const sLeader = new PgLeaderLockSession(cLeader, 42)
  const leaderLocked = await sLeader.tryLock()
  await sLeader.release()

  const cFollower = makeFakeClient(false)
  const sFollower = new PgLeaderLockSession(cFollower, 42)
  const f1 = await sFollower.tryLock()
  const f2 = await sFollower.tryLock()
  await sFollower.release()

  const cLost = makeFakeClient(true)
  const sLost = new PgLeaderLockSession(cLost, 7)
  let lostCount = 0
  sLost.onLost(() => {
    lostCount++
  })
  await sLost.tryLock()
  cLost.emitLost()
  cLost.emitLost()
  await sLost.release()

  // Two competing providers state machine
  let holder = null
  const sessions = new Map()
  const makeFactory = (name) => async () => {
    let lostHandler = null
    const sess = {
      async tryLock() {
        if (holder === null || holder === name) {
          holder = name
          return true
        }
        return false
      },
      async release() {
        if (holder === name) holder = null
      },
      onLost(fn) {
        lostHandler = fn
      },
      drop() {
        if (holder === name) holder = null
        lostHandler?.()
      },
    }
    sessions.set(name, sess)
    return sess
  }

  const events = []
  const p1 = createProvider({ createSession: makeFactory('p1'), retryMs: 50, lockId: 100 })
  const p2 = createProvider({ createSession: makeFactory('p2'), retryMs: 50, lockId: 100 })

  const initialStates = [p1.isLeader(), p1.state(), p2.isLeader(), p2.state()]
  p1.acquire({
    onAcquired: () => events.push('p1:acquired'),
    onLost: () => events.push('p1:lost'),
  })
  await new Promise((r) => setTimeout(r, 30))
  const afterP1Acquire = [p1.isLeader(), p1.state()]

  p2.acquire({
    onAcquired: () => events.push('p2:acquired'),
    onLost: () => events.push('p2:lost'),
  })
  await new Promise((r) => setTimeout(r, 30))
  const afterP2Contend = [p2.isLeader(), p2.state()]

  // Drop p1's session -> p1 demotes, p2 retries & acquires leadership
  sessions.get('p1').drop()
  const p1ImmediateAfterDrop = [p1.isLeader(), p1.state()]
  for (let i = 0; i < 40 && !p2.isLeader(); i++) await new Promise((r) => setTimeout(r, 15))
  const afterFailover = [p1.isLeader(), p2.isLeader(), p2.state()]

  await p1.release()
  await p2.release()
  const afterRelease = [p1.isLeader(), p1.state(), p2.isLeader(), p2.state()]

  console.log(
    JSON.stringify({
      missingUrlError,
      leaderLocked,
      cLeaderQueries: cLeader.queries,
      cLeaderEnded: cLeader.ended,
      followerResults: [f1, f2],
      followerSetIdleCount: cFollower.queries.filter((q) => q.text.includes('idle_session_timeout'))
        .length,
      lostCount,
      cLostSkippedUnlock: !cLost.queries.some((q) => q.text.includes('pg_advisory_unlock')),
      cLostEnded: cLost.ended,
      initialStates,
      afterP1Acquire,
      afterP2Contend,
      p1ImmediateAfterDrop,
      afterFailover,
      afterRelease,
      events,
    }),
  )
}

switch (mode) {
  case 'realtime-sse':
    await runRealtimeSse()
    break
  case 'realtime-socketio':
    await runRealtimeSocketIo()
    break
  case 'realtime-yjs':
    await runRealtimeYjs()
    break
  case 'cron-bullmq':
    await runCronBullMq()
    break
  case 'scheduler-postgresql':
    await runSchedulerPostgresql()
    break
  case 'instance-leadership-postgresql':
    await runInstanceLeadershipPostgresql()
    break
  default:
    throw new Error(`Unknown mode: ${mode}`)
}
