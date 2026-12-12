import * as rt from '@molecule/api-realtime'
import { createProvider } from '@molecule/api-realtime-ws'
const ws = createProvider({ deferAttach: true })
const calls = []
let missing
try {
  rt.getProvider()
} catch (e) {
  missing = e.message
}
for (const name of ['onMessage', 'onConnection', 'onDisconnection', 'onMessage', 'onJoinRequest']) {
  const index = calls.length
  rt[name](() => index)
}
const provider = {}
for (const key of Object.keys(ws))
  provider[key] = (...args) => {
    calls.push([key, ...args.map((a) => (typeof a === 'function' ? 'handler' : a))])
    return ws[key](...args)
  }
rt.setProvider(provider)
rt.onConnection(() => {})
const results = []
for (const [k, ...args] of [
  ['createRoom', 'a', { maxClients: 2, metadata: { tag: 'a' } }],
  ['createRoom', 'b', { persistent: true }],
  ['joinRoom', 'room_1', 'c'],
  ['joinRoom', 'room_1', 'c'],
  ['joinRoom', 'room_1', 'd'],
  ['joinRoom', 'room_1', 'e'],
  ['joinRoom', 'room_2', 'c'],
  ['getPresence', 'room_1'],
  ['getRooms'],
  ['broadcast', 'room_1', 'event', { hi: 1 }],
  ['sendTo', 'c', 'event', {}],
  ['leaveRoom', 'room_2', 'c'],
  ['leaveRoom', 'room_1', 'c'],
  ['leaveRoom', 'room_1', 'd'],
  ['getRooms'],
  ['getPresence', 'room_1'],
  ['leaveRoom', 'room_1', 'd'],
  ['joinRoom', 'room_1', 'd'],
  ['broadcast', 'unknown', 'event', {}],
  ['close'],
  ['close'],
  ['getRooms'],
]) {
  try {
    let value = await rt[k](...args)
    if (k === 'getPresence')
      value = value.map((p) => ({ clientId: p.clientId, joinedAt: p.joinedAt instanceof Date }))
    results.push(JSON.parse(JSON.stringify(value ?? null)))
  } catch (e) {
    results.push({ error: e.message })
  }
}
console.log(JSON.stringify({ missing, calls, results }))
