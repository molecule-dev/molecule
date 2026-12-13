import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import * as Y from 'yjs'
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness'
import { createProvider as createNodeCron } from '@molecule/api-cron-node-cron'
import { createProvider as createSocketIo } from '@molecule/api-realtime-socketio'
import {
  createProvider as createYjs,
  clientIdToAwarenessId,
  YJS_UPDATE_EVENT,
  YJS_AWARENESS_EVENT,
} from '@molecule/api-realtime-yjs'
import { createProvider as createElasticsearch } from '@molecule/api-search-elasticsearch'
import { bond } from '@molecule/api-bond'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'cron-bullmq') {
  // Stub the `bullmq` Redis transport layer in-process so the REAL published
  // `@molecule/api-cron-bullmq` module runs deterministically without needing
  // an unauthenticated local Redis daemon.
  globalThis.__mockBullmqState = {
    kv: new Map(),
    schedulers: new Map(),
    capturedConnections: [],
    lastWorkerProcessor: null,
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'bullmq') {
        return {
          url:
            'data:text/javascript,' +
            encodeURIComponent(`
          const state = globalThis.__mockBullmqState
          export class Queue {
            constructor(name, opts) {
              this.name = name
              this.opts = opts
              state.capturedConnections.push(opts?.connection ?? null)
              this.client = Promise.resolve({
                get: async (k) => state.kv.get(k) ?? null,
                set: async (k, v) => { state.kv.set(k, String(v)); return 'OK' },
                del: async (...keys) => keys.reduce((n, k) => n + (state.kv.delete(k) ? 1 : 0), 0),
              })
            }
            on() {}
            async upsertJobScheduler(id, repeatOpts) {
              state.schedulers.set(id, { id, next: Date.now() + 60_000, repeatOpts })
              return { id }
            }
            async getJobScheduler(id) { return state.schedulers.get(id) }
            async removeJobScheduler(id) { return state.schedulers.delete(id) }
            async close() {}
          }
          export class Worker {
            constructor(name, processor, opts) {
              this.name = name
              this.opts = opts
              state.lastWorkerProcessor = processor
            }
            on() {}
            async close() {}
          }
        `),
          shortCircuit: true,
        }
      }
      return nextResolve(specifier, context)
    },
  })

  const { createProvider: createBullMQCron } = await import('@molecule/api-cron-bullmq')

  let badUrlErr = ''
  try {
    createBullMQCron({ connection: { url: 'http://user:secret@bad-host/0' } })
  } catch (e) {
    badUrlErr = e.message
  }

  const cron = createBullMQCron({
    connection: { url: 'rediss://alice:p%40ss@redis.internal:6380/2' },
    queueName: 'php-cron-ref',
    timezone: 'UTC',
  })
  const capturedConnection = globalThis.__mockBullmqState.capturedConnections[0]

  let ran = 0
  const id = await cron.schedule(
    'nightly-sync',
    '0 3 * * *',
    async () => {
      ran += 1
    },
    { runOnInit: true },
  )
  const list1 = normalize(await cron.list())
  await cron.pause(id)
  const pausedKeys = [...globalThis.__mockBullmqState.kv.keys()]
  const listPaused = normalize(await cron.list())
  await globalThis.__mockBullmqState.lastWorkerProcessor({ name: id }) // skipped while paused
  await cron.resume(id)
  const listResumed = normalize(await cron.list())
  await globalThis.__mockBullmqState.lastWorkerProcessor({ name: id }) // executes once active
  await cron.runNow(id)
  const listAfterRun = normalize(await cron.list())

  const failId = await cron.schedule('failing-job', '0 4 * * *', async () => {
    throw new Error('private db password')
  })
  let tickFailErr = ''
  try {
    await globalThis.__mockBullmqState.lastWorkerProcessor({ name: failId })
  } catch (e) {
    tickFailErr = e.message
  }
  await cron.cancel(failId)

  await cron.cancel(id)
  const listAfterCancel = normalize(await cron.list())

  let missingCancelErr = ''
  try {
    await cron.cancel('does-not-exist')
  } catch (e) {
    missingCancelErr = e.message
  }
  let missingPauseErr = ''
  try {
    await cron.pause('does-not-exist')
  } catch (e) {
    missingPauseErr = e.message
  }
  let missingRunErr = ''
  try {
    await cron.runNow('does-not-exist')
  } catch (e) {
    missingRunErr = e.message
  }

  await cron.close()

  const stripTimes = (jobs) =>
    jobs.map((j) => ({
      id: j.id,
      name: j.name,
      cron: j.cron,
      status: j.status,
      runCount: j.runCount,
      hasLastRun: j.lastRun !== undefined,
      hasNextRun: j.nextRun !== undefined,
    }))

  console.log(
    JSON.stringify(
      normalize({
        badUrlErr,
        capturedConnection: {
          host: capturedConnection.host,
          port: capturedConnection.port,
          username: capturedConnection.username,
          password: capturedConnection.password,
          db: capturedConnection.db,
          hasTls: Boolean(capturedConnection.tls),
        },
        id,
        ran,
        pausedKeys,
        list1: stripTimes(list1),
        listPaused: stripTimes(listPaused),
        listResumed: stripTimes(listResumed),
        listAfterRun: stripTimes(listAfterRun),
        tickFailErr,
        listAfterCancel,
        missingCancelErr,
        missingPauseErr,
        missingRunErr,
      }),
    ),
  )
} else if (kind === 'cron-node-cron') {
  const cron = createNodeCron({ timezone: 'UTC' })
  let invalidErr = ''
  try {
    await cron.schedule('bad-job', 'not a cron', async () => {})
  } catch (e) {
    invalidErr = e.message
  }

  let ran = 0
  const id = await cron.schedule(
    'sync-job',
    '0 3 * * *',
    async () => {
      ran += 1
    },
    { runOnInit: true, maxRuns: 2 },
  )
  const list1 = normalize(await cron.list())
  await cron.pause(id)
  const listPaused = normalize(await cron.list())
  await cron.resume(id)
  const listResumed = normalize(await cron.list())
  await cron.runNow(id)
  const listCompleted = normalize(await cron.list())

  let limitErr = ''
  try {
    await cron.runNow(id)
  } catch (e) {
    limitErr = e.message.replace(id, '<ID>')
  }

  await cron.resume(id)
  const listStillCompleted = normalize(await cron.list())

  await cron.cancel(id)
  let missingErr = ''
  try {
    await cron.cancel('missing-id')
  } catch (e) {
    missingErr = e.message
  }

  await cron.schedule('six-field', '*/10 * * * * *', async () => {})
  const list6 = normalize(await cron.list())
  await cron.close()
  const listAfterClose = normalize(await cron.list())

  const stripJob = (jobs) =>
    jobs.map((j) => ({
      name: j.name,
      cron: j.cron,
      status: j.status,
      runCount: j.runCount,
      hasLastRun: j.lastRun !== undefined,
      hasNextRun: j.nextRun !== undefined,
    }))

  console.log(
    JSON.stringify(
      normalize({
        invalidErr,
        ran,
        list1: stripJob(list1),
        listPaused: stripJob(listPaused),
        listResumed: stripJob(listResumed),
        listCompleted: stripJob(listCompleted),
        limitErr,
        listStillCompleted: stripJob(listStillCompleted),
        missingErr,
        list6Count: list6.length,
        list6Name: list6[0]?.name,
        listAfterClose,
      }),
    ),
  )
} else if (kind === 'realtime-socketio') {
  const provider = createSocketIo({ deferAttach: true, namespace: '/' })
  const r1 = normalize(
    await provider.createRoom('lobby', { metadata: { topic: 'general' }, maxClients: 2 }),
  )
  const r2 = normalize(await provider.createRoom('persist', { persistent: true }))
  await provider.joinRoom(r1.id, 'u1')
  await provider.joinRoom(r1.id, 'u1')
  await provider.joinRoom(r1.id, 'u2')
  let fullErr = ''
  try {
    await provider.joinRoom(r1.id, 'u3')
  } catch (e) {
    fullErr = e.message
  }
  const roomsBefore = normalize(await provider.getRooms())
  const presenceBefore = (await provider.getPresence(r1.id)).map((p) => p.clientId)

  await provider.broadcast('unknown-room', 'ping', { ok: true })

  let sendMissingErr = ''
  try {
    await provider.sendTo('ghost', 'hi', {})
  } catch (e) {
    sendMissingErr = e.message
  }

  await provider.leaveRoom(r1.id, 'u1')
  await provider.leaveRoom(r1.id, 'u2')
  await provider.joinRoom(r2.id, 'u1')
  await provider.leaveRoom(r2.id, 'u1')
  const roomsAfterLeave = normalize(await provider.getRooms())

  let missingPresenceErr = ''
  try {
    await provider.getPresence(r1.id)
  } catch (e) {
    missingPresenceErr = e.message
  }

  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}/socket.io/?EIO=4&transport=polling`
  const receivedMessages = []
  provider.onJoinRequest((req) => {
    if (req.room === 'crash') throw new Error('boom')
    return req.room === 'allowed'
  })
  provider.onMessage((room, clientId, event, data) => {
    receivedMessages.push({ room, event, data })
  })
  provider.attachHttpServer(server)

  const openRes = await (await fetch(baseUrl)).text()
  const sid = JSON.parse(openRes.slice(1)).sid
  await fetch(`${baseUrl}&sid=${sid}`, { method: 'POST', body: '40' })
  await (await fetch(`${baseUrl}&sid=${sid}`)).text()

  const sendAndRead = async (packet) => {
    await fetch(`${baseUrl}&sid=${sid}`, { method: 'POST', body: packet })
    const raw = await (await fetch(`${baseUrl}&sid=${sid}`)).text()
    return raw
      .split('\x1e')
      .filter((p) => p.startsWith('42'))
      .map((p) => JSON.parse(p.slice(2)))
  }

  const invalidJoin = await sendAndRead('42["molecule:join",{"room":""}]')
  const deniedJoin = await sendAndRead('42["molecule:join",{"room":"secret"}]')
  const errorJoin = await sendAndRead('42["molecule:join",{"room":"crash"}]')
  const okJoin = await sendAndRead('42["molecule:join",{"room":"allowed"}]')
  await fetch(`${baseUrl}&sid=${sid}`, {
    method: 'POST',
    body: '42["molecule:room-send",{"room":"allowed","event":"chat","data":{"text":"hi"}}]',
  })
  const leftRes = await sendAndRead('42["molecule:leave",{"room":"allowed"}]')

  await provider.close()
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))

  const stripClientId = (events) =>
    events.map(([ev, payload]) => {
      if (ev === 'molecule:presence') {
        return [ev, { room: payload.room, count: payload.presence.length }]
      }
      return [ev, payload]
    })

  console.log(
    JSON.stringify(
      normalize({
        r1,
        r2,
        fullErr,
        roomsBefore,
        presenceBefore,
        sendMissingErr,
        roomsAfterLeave,
        missingPresenceErr,
        invalidJoin: stripClientId(invalidJoin),
        deniedJoin: stripClientId(deniedJoin),
        errorJoin: stripClientId(errorJoin),
        okJoin: stripClientId(okJoin),
        receivedMessages,
        leftRes: stripClientId(leftRes),
      }),
    ),
  )
} else if (kind === 'realtime-yjs') {
  const hashChecks = ['alice', 'bob-123', 'user:café', ''].map((s) => [s, clientIdToAwarenessId(s)])

  const docA = new Y.Doc()
  docA.getText('content').insert(0, 'Hello')
  const updateA = Y.encodeStateAsUpdate(docA)

  const docB = new Y.Doc()
  docB.getText('content').insert(0, 'World')
  const updateB = Y.encodeStateAsUpdate(docB)

  const awDoc = new Y.Doc()
  const aw = new Awareness(awDoc)
  aw.setLocalState({ user: { name: 'Alice', color: '#ff0000' } })
  const awUpdate = encodeAwarenessUpdate(aw, [awDoc.clientID])
  aw.destroy()
  awDoc.destroy()
  docA.destroy()
  docB.destroy()

  const delivered = []
  const provider = createYjs({ transport: { send: (msg) => delivered.push(msg) } })
  const appMessages = []
  const connected = []
  const disconnected = []
  provider.onConnection((cid) => connected.push(cid))
  provider.onDisconnection((cid, reason) => disconnected.push([cid, reason]))
  provider.onMessage((room, cid, event, data) => appMessages.push({ room, cid, event, data }))

  const room = normalize(
    await provider.createRoom('doc-1', { metadata: { kind: 'notes' }, maxClients: 2 }),
  )
  await provider.joinRoom(room.id, 'alice')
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
    data: awUpdate,
  })
  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: 'chat',
    data: { text: 'hey' },
  })

  const presenceAlice = (await provider.getPresence(room.id)).map((p) => ({
    clientId: p.clientId,
    awareness: p.metadata?.awareness ?? null,
  }))

  await provider.joinRoom(room.id, 'bob')
  provider.applyInbound({
    roomId: room.id,
    clientId: 'bob',
    event: YJS_UPDATE_EVENT,
    data: updateB,
  })

  let badUpdateErr = ''
  try {
    await provider.broadcast(room.id, YJS_UPDATE_EVENT, 'not-bytes')
  } catch (e) {
    badUpdateErr = e.message
  }

  let fullErr = ''
  try {
    await provider.joinRoom(room.id, 'charlie')
  } catch (e) {
    fullErr = e.message
  }

  await provider.sendTo('bob', 'ping', { n: 1 })
  await provider.leaveRoom(room.id, 'alice')
  const presenceAfterLeave = (await provider.getPresence(room.id)).map((p) => ({
    clientId: p.clientId,
    awareness: p.metadata?.awareness ?? null,
  }))

  await provider.close()

  const serializeMsg = (m) => ({
    roomId: m.roomId,
    clientId: m.clientId,
    event: m.event,
    isBinary: m.data instanceof Uint8Array,
    data: m.data instanceof Uint8Array ? Buffer.from(m.data).toString('base64') : m.data,
  })

  console.log(
    JSON.stringify(
      normalize({
        hashChecks,
        updateAB64: Buffer.from(updateA).toString('base64'),
        updateBB64: Buffer.from(updateB).toString('base64'),
        awUpdateB64: Buffer.from(awUpdate).toString('base64'),
        room,
        connected,
        disconnected,
        appMessages,
        presenceAlice,
        presenceAfterLeave,
        badUpdateErr,
        fullErr,
        deliveredEvents: delivered.map((m) => ({
          roomId: m.roomId,
          clientId: m.clientId,
          event: m.event,
          isBinary: m.data instanceof Uint8Array,
        })),
        firstSnapshotB64: serializeMsg(delivered[0]).data,
        bobSnapshotEventCount: delivered.filter((m) => m.clientId === 'bob').length,
      }),
    ),
  )
} else if (kind === 'search-elasticsearch') {
  const calls = []
  const queue = [
    { status: 200, body: { acknowledged: true, index: 'app-articles' } },
    {
      status: 400,
      body: { error: { type: 'resource_already_exists_exception', reason: 'already exists' } },
    },
    { status: 201, body: { _id: 'doc-1', result: 'created' } },
    {
      status: 200,
      body: {
        errors: true,
        items: [
          { index: { _id: 'doc-2', status: 201 } },
          {
            index: {
              _id: 'doc-3',
              status: 400,
              error: { type: 'mapper_parsing_exception', reason: 'bad field' },
            },
          },
        ],
      },
    },
    {
      status: 200,
      body: {
        hits: {
          total: { value: 2, relation: 'eq' },
          hits: [
            {
              _id: 'doc-1',
              _score: 1.5,
              _source: { title: 'Hello Molecule', category: 'news' },
              highlight: { title: ['<em>Hello</em> Molecule'] },
            },
          ],
        },
        aggregations: {
          category: { buckets: [{ key: 'news', doc_count: 2 }] },
        },
      },
    },
    {
      status: 200,
      body: {
        hits: {
          total: 1,
          hits: [
            { _id: 'doc-2', _score: 1.0, _source: { title: 'Browse Item', category: 'docs' } },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        hits: {
          hits: [{ _id: 'doc-1', _score: 2.25, _source: { count: 5, title: 'Hello Molecule' } }],
        },
      },
    },
    {
      status: 200,
      body: { _id: 'doc-1', found: true, _source: { title: 'Hello Molecule', category: 'news' } },
    },
    { status: 404, body: { _id: 'missing', found: false } },
    { status: 200, body: { _id: 'doc-1', result: 'deleted' } },
    { status: 200, body: { acknowledged: true } },
    { status: 401, body: { error: 'unauthorized' } },
  ]

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      calls.push({
        method: req.method,
        url: req.url,
        authorization: req.headers['authorization'] ?? null,
        contentType: req.headers['content-type'] ?? null,
        body: rawBody || null,
      })
      const next = queue.shift()
      res.writeHead(next.status, {
        'content-type': 'application/json',
        'x-elastic-product': 'Elasticsearch',
      })
      res.end(JSON.stringify(next.body))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const es = createElasticsearch({
      node: `http://127.0.0.1:${port}`,
      apiKey: 'es_secret_key',
      indexPrefix: 'app',
      maxRetries: 0,
    })

    let textFilterErr = ''
    try {
      await es.createIndex('articles', { fields: { title: 'text' }, filterableFields: ['title'] })
    } catch (e) {
      textFilterErr = e.message
    }

    await es.createIndex('articles', {
      fields: {
        title: 'text',
        category: 'keyword',
        views: 'number',
        published: 'boolean',
        createdAt: 'date',
        loc: 'geo',
      },
      filterableFields: ['category'],
    })
    await es.createIndex('articles')
    await es.index('articles', 'doc-1', { title: 'Hello Molecule', category: 'news' })
    const bulkRes = await es.bulkIndex('articles', [
      { id: 'doc-2', document: { title: 'Second' } },
      { id: 'doc-3', document: { title: 'Bad' } },
    ])
    const searchRes = await es.search('articles', {
      text: 'Hello',
      filters: { category: 'news' },
      sort: [{ field: 'views', direction: 'desc' }],
      page: 2,
      perPage: 5,
      highlight: true,
      facets: ['category'],
    })
    const browseRes = await es.search('articles', { text: '   ', highlight: true })
    const suggestRes = await es.suggest('articles', 'Hel', {
      limit: 3,
      fuzzy: true,
      fields: ['title'],
    })
    const docFound = await es.getDocument('articles', 'doc-1')
    const docMissing = await es.getDocument('articles', 'missing')
    await es.delete('articles', 'doc-1')
    await es.deleteIndex('articles')

    let authErr = ''
    try {
      await es.getDocument('articles', 'doc-1')
    } catch (e) {
      authErr = e.message
    }

    let rangeErr = ''
    try {
      await es.search('articles', { text: 'hi', page: 0 })
    } catch (e) {
      rangeErr = e.message
    }

    delete searchRes.processingTimeMs
    delete browseRes.processingTimeMs

    console.log(
      JSON.stringify(
        normalize({
          textFilterErr,
          bulkRes,
          searchRes,
          browseRes,
          suggestRes,
          docFound,
          docMissing,
          authErr,
          rangeErr,
          calls,
        }),
      ),
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}
