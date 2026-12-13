import { setStore } from '@molecule/api-database'
import { setProvider } from '@molecule/api-realtime'
import * as rooms from '@molecule/api-realtime-rooms'
const tables = { realtime_rooms: [], realtime_room_members: [] }
const matches = (where) => (row) => where.every(({ field, value }) => row[field] === value)
setStore({
  create: async (table, data) => {
    tables[table].push(data)
    return { data }
  },
  findOne: async (table, where) => tables[table].find(matches(where)),
  findMany: async (table, { where }) => tables[table].filter(matches(where)),
  count: async (table, where) => tables[table].filter(matches(where)).length,
  deleteMany: async (table, where) => {
    tables[table] = tables[table].filter((row) => !matches(where))
  },
})
let handler
const events = []
setProvider({
  onMessage: (fn) => {
    handler = fn
  },
  broadcast: async (channel, kind, data) => {
    events.push([channel, kind, data])
    handler(channel, 'id', kind, data)
  },
})
const id = process.argv[2]
const options = {
  id,
  ownerId: 'host',
  kind: 'forum',
  capacity: 2,
  isPublic: true,
  joinCode: 'code',
}
const calls = [
  ['createRoom', { ...options, capacity: 0 }],
  ['createRoom', options],
  ['joinRoom', id, 'one', 'bad'],
  ['joinRoom', id, 'one', 'code'],
  ['joinRoom', id, 'one', 'code'],
  ['joinRoom', id, 'two', 'code'],
  ['listMembers', id],
  ['assertCanAct', id, 'host', 'host'],
  ['assertCanAct', id, 'one', 'host'],
  ['assertCanAct', id, 'invalid'],
  ['assertCanAct', id, 'host', 'guest'],
  ['leaveRoom', id, 'one'],
  ['joinRoom', id, 'two', 'code'],
  ['closeRoom', id],
  ['joinRoom', id, 'three'],
  ['listMembers', id],
]
const results = []
for (const [name, ...args] of calls) {
  try {
    results.push((await rooms[name](...args)) ?? null)
  } catch (e) {
    results.push({ error: e.message, name: e.name })
  }
}
const unsubscribe = rooms.subscribe(id, (event) => events.push(event))
const data = { kind: 'notice', payload: { ok: true }, sentAt: new Date('2026-01-02T03:04:05.000Z') }
events.push(await rooms.broadcast(id, data))
unsubscribe()
await rooms.broadcast(id, data)
console.log(
  JSON.stringify({ calls, results, events }, (k, v) =>
    ['joinedAt', 'createdAt'].includes(k) ? Number.isFinite(Date.parse(v)) : v,
  ),
)
