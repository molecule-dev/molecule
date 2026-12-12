import { createHash } from 'node:crypto'
import http from 'node:http'

import { bond } from '@molecule/api-bond'
import * as rtSocketio from '@molecule/api-realtime-socketio'
import * as rtSse from '@molecule/api-realtime-sse'
import * as rtWs from '@molecule/api-realtime-ws'
import * as rtYjs from '@molecule/api-realtime-yjs'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const out = {}

async function catchErr(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

function listenEphemeral(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port)),
  )
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function writeVarUint(outArr, num) {
  let n = num >>> 0
  while (n > 0x7f) {
    outArr.push(0x80 | (n & 0x7f))
    n >>>= 7
  }
  outArr.push(n & 0x7f)
}

function encodeAwarenessFrame(clientId, clock, state) {
  const bytes = []
  writeVarUint(bytes, 1)
  writeVarUint(bytes, clientId)
  writeVarUint(bytes, clock)
  const json = Buffer.from(JSON.stringify(state), 'utf8')
  writeVarUint(bytes, json.length)
  for (const b of json) bytes.push(b)
  return new Uint8Array(bytes)
}

// 1. @molecule/api-realtime-socketio
{
  const server = http.createServer()
  const provider = rtSocketio.createProvider({ deferAttach: true })
  provider.attachHttpServer(server)
  const port = await listenEphemeral(server)

  const received = []
  const guardCalls = []
  provider.onMessage((roomId, clientId, event, data) => {
    received.push({ roomId, hasClient: Boolean(clientId), event, data })
  })
  provider.onJoinRequest((req) => {
    guardCalls.push({ room: req.room, auth: req.auth })
    return req.room !== 'secret'
  })

  // Managed room lifecycle
  const r1 = await provider.createRoom('lobby', { maxClients: 1, persistent: false })
  await provider.joinRoom(r1.id, 'c1')
  // Re-joining same client on full room is a no-op in socketio!
  await provider.joinRoom(r1.id, 'c1')
  const fullErr = await catchErr(() => provider.joinRoom(r1.id, 'c2'))
  const p1 = (await provider.getPresence(r1.id)).map((p) => p.clientId)
  // Broadcast to nonexistent room is safe no-op in socketio
  await provider.broadcast('no-such-room', 'ping', { ok: true })
  const sendUnknownErr = await catchErr(() => provider.sendTo('missing-client', 'hi', {}))
  await provider.leaveRoom(r1.id, 'c1')
  const roomsAfterLeave = await provider.getRooms()
  const presenceMissingErr = await catchErr(() => provider.getPresence(r1.id))

  // Engine.IO v4 polling protocol handshake + molecule:join / room-send / leave
  const base = `http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`
  const openText = await (await fetch(base)).text()
  const sid = JSON.parse(openText.slice(1)).sid
  await fetch(`${base}&sid=${sid}`, { method: 'POST', body: '40{"token":"abc"}' })
  await fetch(`${base}&sid=${sid}`) // drain 40 ack

  await fetch(`${base}&sid=${sid}`, {
    method: 'POST',
    body: '42["molecule:join",{"room":"public-room"}]',
  })
  const joinPoll = await (await fetch(`${base}&sid=${sid}`)).text()

  await fetch(`${base}&sid=${sid}`, {
    method: 'POST',
    body: '42["molecule:join",{"room":"secret"}]',
  })
  const denyPoll = await (await fetch(`${base}&sid=${sid}`)).text()

  await fetch(`${base}&sid=${sid}`, {
    method: 'POST',
    body: '42["molecule:room-send",{"room":"public-room","event":"chat","data":{"msg":"hi"}}]',
  })
  await fetch(`${base}&sid=${sid}`, {
    method: 'POST',
    body: '42["molecule:leave",{"room":"public-room"}]',
  })
  const leavePoll = await (await fetch(`${base}&sid=${sid}`)).text()

  await provider.close()
  await closeServer(server)

  out.socketio = {
    r1,
    fullErr,
    p1,
    sendUnknownErr,
    roomsAfterLeave,
    presenceMissingErr,
    guardCalls,
    received,
    joinHasJoined: joinPoll.includes('molecule:joined'),
    joinHasPresence: joinPoll.includes('molecule:presence'),
    denyHasDenied:
      denyPoll.includes('molecule:join-denied') && denyPoll.includes('"reason":"denied"'),
    leaveHasLeft: leavePoll.includes('molecule:left'),
  }
}

// 2. @molecule/api-realtime-sse
{
  const server = http.createServer()
  const provider = rtSse.createProvider({ deferAttach: true, path: '/sse', corsOrigin: '*' })
  provider.attachHttpServer(server)
  const port = await listenEphemeral(server)

  const received = []
  provider.onMessage((roomId, clientId, event, data) => {
    received.push({ roomId, hasClient: Boolean(clientId), event, data })
  })
  provider.onJoinRequest((req) => {
    if (req.room === 'boom') throw new Error('guard boom')
    return req.room !== 'denied-room' && req.auth.token === 'tok1'
  })

  const r1 = await provider.createRoom('sse-room', { maxClients: 1 })
  await provider.joinRoom(r1.id, 'u1')
  const fullErr = await catchErr(() => provider.joinRoom(r1.id, 'u1'))
  const broadcastMissingErr = await catchErr(() => provider.broadcast('nope', 'e', {}))
  const sendMissingErr = await catchErr(() => provider.sendTo('nope', 'e', {}))

  // OPTIONS preflight
  const optRes = await fetch(`http://127.0.0.1:${port}/sse`, { method: 'OPTIONS' })
  const method405 = await fetch(`http://127.0.0.1:${port}/sse`, { method: 'DELETE' })

  // Open SSE stream with ?token=tok1&room=alpha,denied-room,boom
  const controller = new AbortController()
  const sseRes = await fetch(
    `http://127.0.0.1:${port}/sse?token=tok1&room=alpha,denied-room,boom`,
    { signal: controller.signal },
  )
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events = []
  async function readUntil(count) {
    while (events.length < count) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop()
      for (const frame of parts) {
        const lines = frame.split('\n')
        const ev = lines.find((l) => l.startsWith('event: '))?.slice(7)
        const dat = lines.find((l) => l.startsWith('data: '))?.slice(6)
        if (ev && dat) events.push({ event: ev, data: JSON.parse(dat) })
      }
    }
  }
  // connected, molecule:joined(alpha), molecule:presence(alpha), molecule:join-denied(denied-room), molecule:join-denied(boom)
  await readUntil(5)
  const clientId = events[0].data.clientId

  // POST checks
  const badJson = await fetch(`http://127.0.0.1:${port}/sse`, { method: 'POST', body: '{bad' })
  const missingCid = await fetch(`http://127.0.0.1:${port}/sse`, {
    method: 'POST',
    body: JSON.stringify({ event: 'hi' }),
  })
  const wrongToken = await fetch(`http://127.0.0.1:${port}/sse?token=wrong`, {
    method: 'POST',
    body: JSON.stringify({ clientId, event: 'hi' }),
  })
  const unjoinedSend = await fetch(`http://127.0.0.1:${port}/sse?token=tok1`, {
    method: 'POST',
    body: JSON.stringify({
      clientId,
      event: 'molecule:room-send',
      data: { room: 'other', event: 'chat', data: 1 },
    }),
  })
  const okSend = await fetch(`http://127.0.0.1:${port}/sse?token=tok1`, {
    method: 'POST',
    body: JSON.stringify({
      clientId,
      event: 'molecule:room-send',
      data: { room: 'alpha', event: 'chat', data: { hello: 'sse' } },
    }),
  })
  const unknownReserved = await fetch(`http://127.0.0.1:${port}/sse?token=tok1`, {
    method: 'POST',
    body: JSON.stringify({ clientId, event: 'molecule:unknown', data: {} }),
  })
  await provider.broadcast('alpha', 'server-push', { n: 7 })
  await readUntil(6)

  controller.abort()
  await provider.close()
  await provider.close() // idempotent
  await closeServer(server)

  out.sse = {
    fullErr,
    broadcastMissingErr,
    sendMissingErr,
    optStatus: optRes.status,
    optAllowOrigin: optRes.headers.get('access-control-allow-origin'),
    method405Status: method405.status,
    streamEvents: events.map((e) => ({
      event: e.event,
      room: e.data.room ?? null,
      reason: e.data.reason ?? null,
      n: e.data.n ?? null,
      presenceCount: e.data.presence?.length ?? null,
    })),
    postStatuses: {
      badJson: [badJson.status, await badJson.json()],
      missingCid: [missingCid.status, await missingCid.json()],
      wrongToken: [wrongToken.status, await wrongToken.json()],
      unjoinedSend: [unjoinedSend.status, await unjoinedSend.json()],
      okSend: [okSend.status, await okSend.json()],
      unknownReserved: [unknownReserved.status, await unknownReserved.json()],
    },
    received,
  }
}

// 3. @molecule/api-realtime-ws
{
  const server = http.createServer()
  const provider = rtWs.createProvider({ deferAttach: true })
  provider.attachHttpServer(server)
  const port = await listenEphemeral(server)

  const received = []
  const guardCalls = []
  provider.onMessage((roomId, clientId, event, data) => {
    received.push({ roomId, hasClient: Boolean(clientId), event, data })
  })
  provider.onJoinRequest((req) => {
    guardCalls.push({ room: req.room, auth: req.auth })
    return req.room !== 'private'
  })

  const r1 = await provider.createRoom('ws-room', { maxClients: 1 })
  await provider.joinRoom(r1.id, 'w1')
  const fullErr = await catchErr(() => provider.joinRoom(r1.id, 'w1'))
  const broadcastMissingErr = await catchErr(() => provider.broadcast('nope', 'e', {}))
  const sendMissingErr = await catchErr(() => provider.sendTo('nope', 'e', {}))

  // Connect with built-in WebSocket client
  const frames = []
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=ws-tok`)
    ws.addEventListener('error', reject)
    ws.addEventListener('message', (ev) => {
      frames.push(JSON.parse(String(ev.data)))
      if (frames.length === 5) {
        ws.close()
        resolve()
      }
    })
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ event: 'molecule:join', data: { room: 'chat' } }))
      ws.send(JSON.stringify({ event: 'molecule:join', data: { room: 'private' } }))
      ws.send(JSON.stringify({ event: 'molecule:join', data: {} }))
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            event: 'molecule:room-send',
            data: { room: 'chat', event: 'msg', data: { text: 'hello-ws' } },
          }),
        )
        ws.send(JSON.stringify({ event: 'molecule:leave', data: { room: 'chat' } }))
      }, 30)
    })
  })

  await provider.close()
  await provider.close() // idempotent
  await closeServer(server)

  out.ws = {
    fullErr,
    broadcastMissingErr,
    sendMissingErr,
    guardCalls,
    received,
    frames: frames.map((f) => ({
      event: f.event,
      room: f.data?.room ?? null,
      reason: f.data?.reason ?? null,
      presenceCount: f.data?.presence?.length ?? null,
    })),
  }
}

// 4. @molecule/api-realtime-yjs
{
  const hashes = ['', 'alice', 'bob', 'user-123', '😀'].map((id) => [
    id,
    rtYjs.clientIdToAwarenessId(id),
  ])

  const provider = rtYjs.createProvider()
  const events = []
  const conns = []
  const disconns = []
  provider.onConnection((cid) => conns.push(cid))
  provider.onDisconnection((cid, reason) => disconns.push([cid, reason]))
  provider.onMessage((roomId, clientId, event, data) =>
    events.push({ roomId, clientId, event, data }),
  )

  const room = await provider.createRoom('board', { persistent: true, maxClients: 2 })
  await provider.joinRoom(room.id, 'alice')
  const initMsgs = provider.pending()

  // Mutate via another room's Y.Doc to get a real Yjs v1 update
  const srcRoom = await provider.createRoom('src', { persistent: true })
  const srcDoc = provider.getDoc(srcRoom.id)
  srcDoc.clientID = 1001
  srcDoc.getMap('shapes').set('s1', { x: 10, y: 20 })
  srcDoc.getText('notes').insert(0, 'hello')
  await provider.joinRoom(srcRoom.id, 'extractor')
  const docUpdate = provider.pending().find((m) => m.event === rtYjs.YJS_UPDATE_EVENT).data

  // Join bob, push doc update and awareness update from alice
  await provider.joinRoom(room.id, 'bob')
  provider.pending()
  const fullErr = await catchErr(() => provider.joinRoom(room.id, 'charlie'))

  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: rtYjs.YJS_UPDATE_EVENT,
    data: docUpdate,
  })
  const relayDoc = provider.pending()

  const awUpdate = encodeAwarenessFrame(7777, 1, { user: 'Alice', cursor: { x: 5 } })
  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: rtYjs.YJS_AWARENESS_EVENT,
    data: awUpdate,
  })
  const relayAw = provider.pending()

  // Application-level inbound message
  provider.applyInbound({
    roomId: room.id,
    clientId: 'alice',
    event: 'chat',
    data: { text: 'yo' },
  })

  const presenceBeforeLeave = (await provider.getPresence(room.id)).map((p) => ({
    clientId: p.clientId,
    metadata: p.metadata ?? null,
  }))

  // Invalid non-Uint8Array payload error
  const badUpdateErr = await catchErr(() =>
    provider.broadcast(room.id, rtYjs.YJS_UPDATE_EVENT, 'not-bytes'),
  )

  // Leave room -> removes alice's tracked awareness id 7777 and broadcasts removal update
  await provider.leaveRoom(room.id, 'alice')
  const leaveMsgs = provider.pending()

  // New joiner receives merged doc snapshot
  await provider.joinRoom(room.id, 'dave')
  const daveSnap = provider.pending()

  await provider.close()

  out.yjs = {
    constants: {
      YJS_UPDATE_EVENT: rtYjs.YJS_UPDATE_EVENT,
      YJS_AWARENESS_EVENT: rtYjs.YJS_AWARENESS_EVENT,
    },
    hashes,
    conns,
    disconns,
    events,
    initMsgs: initMsgs.map((m) => ({
      roomId: m.roomId,
      clientId: m.clientId,
      event: m.event,
      bytes: Array.from(m.data),
    })),
    docUpdateBytes: Array.from(docUpdate),
    awUpdateBytes: Array.from(awUpdate),
    fullErr,
    relayDoc: relayDoc.map((m) => ({
      roomId: m.roomId,
      clientId: m.clientId,
      event: m.event,
      bytes: Array.from(m.data),
    })),
    relayAw: relayAw.map((m) => ({
      roomId: m.roomId,
      clientId: m.clientId,
      event: m.event,
      bytes: Array.from(m.data),
    })),
    presenceBeforeLeave,
    badUpdateErr,
    leaveMsgs: leaveMsgs.map((m) => ({
      roomId: m.roomId,
      clientId: m.clientId,
      event: m.event,
      bytes: Array.from(m.data),
    })),
    daveSnap: daveSnap.map((m) => ({
      roomId: m.roomId,
      clientId: m.clientId,
      event: m.event,
      bytes: Array.from(m.data),
    })),
  }
}

console.log(JSON.stringify(out))
