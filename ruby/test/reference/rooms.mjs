import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as realtime from '@molecule/api-realtime'
import * as rooms from '@molecule/api-realtime-rooms'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
const ddl = [
  'CREATE TABLE realtime_rooms (id TEXT PRIMARY KEY,kind TEXT,owner_id TEXT,capacity INTEGER,join_code TEXT,is_public BOOLEAN,created_at TEXT)',
  'CREATE TABLE realtime_room_members (room_id TEXT,user_id TEXT,role TEXT,joined_at TEXT,PRIMARY KEY(room_id,user_id))',
]
for (const sql of ddl) await db.query(sql)
const events = []
let handler
realtime.setProvider({
  onMessage: (fn) => (handler = fn),
  broadcast: async (...args) => events.push(args),
})
const options = {
  id: 'one',
  ownerId: 'host',
  kind: 'class',
  capacity: 2,
  joinCode: 'class-code',
  isPublic: true,
}
const fmt = ({ joinedAt, createdAt, ...fields }) => ({
  ...fields,
  timed: !isNaN((joinedAt ?? createdAt).getTime()),
})
async function run(fn) {
  try {
    events.push(fmt(await fn()))
  } catch (e) {
    events.push([e.name, e.message])
  }
}
await run(() => rooms.createRoom(options))
await run(() => rooms.joinRoom('one', 'guest', 'bad'))
await run(() => rooms.joinRoom('one', 'guest', 'class-code'))
await run(() => rooms.joinRoom('one', 'guest', 'class-code'))
await run(() => rooms.joinRoom('one', 'third', 'class-code'))
await run(() => rooms.assertCanAct('one', 'guest', 'host'))
await run(() => rooms.assertCanAct('one', 'host', 'guest'))
await run(() => rooms.assertCanAct('one', 'third'))
events.push((await rooms.listMembers('one')).map(fmt))
const unsubscribe = rooms.subscribe('one', (e) => events.push(e))
const sentAt = new Date('2025-01-02T03:04:05.000Z')
const event = { kind: 'answer', payload: { id: 42 }, sentAt }
events.push(await rooms.broadcast('one', event))
handler(rooms.channelFor('one'), 'guest', event.kind, event)
unsubscribe()
unsubscribe()
handler(rooms.channelFor('one'), 'guest', event.kind, event)
await rooms.leaveRoom('one', 'guest')
events.push((await rooms.listMembers('one')).map(fmt))
await rooms.closeRoom('one')
await run(() => rooms.joinRoom('one', 'guest'))
console.log(JSON.stringify({ ddl, events, options, event }))
await pool.end()
