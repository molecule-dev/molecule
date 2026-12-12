import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import { setProvider } from '@molecule/api-realtime'
import * as p from '@molecule/api-realtime-rooms'
const db = new DatabaseSync(':memory:')
const ddl = await readFile(
  new URL(
    './node_modules/@molecule/api-realtime-rooms/src/__setup__/realtime_rooms.sql',
    import.meta.url,
  ),
  'utf8',
)
db.exec(ddl.replaceAll('DEFAULT gen_random_uuid()', '').replaceAll('DEFAULT now()', ''))
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    args = args.map((v) =>
      v instanceof Date ? v.toISOString() : typeof v === 'boolean' ? Number(v) : v,
    )
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
const messages = [],
  seen = []
let receive
setProvider({
  onMessage: (fn) => {
    receive = fn
  },
  async broadcast(channel, kind, data) {
    messages.push({ channel, kind, data })
    receive(channel, 'client', kind, data)
  },
})
const Native = Date
let time = 1780000000123
globalThis.Date = class extends Native {
  constructor(...args) {
    super(...(args.length ? args : [time]))
  }
  static now() {
    return time
  }
}
const rows = []
async function run(method, ...args) {
  time += 1250
  const row = { method, args, time }
  try {
    row.value = await p[method](...args)
  } catch (e) {
    row.error = e.message
    row.name = e.name
  }
  rows.push(row)
}
for (let n = 0; n < 12; n++) {
  const id = 'room-' + n
  const code = n % 2 ? 'invite' : undefined
  await run('createRoom', { id, ownerId: 'owner', capacity: 0, kind: 'test' })
  await run('createRoom', {
    id,
    ownerId: 'owner',
    capacity: n % 4 === 0 ? undefined : 2,
    kind: 'test',
    joinCode: code,
    isPublic: n % 3 !== 0,
  })
  await run('assertCanAct', id, 'owner', 'host')
  await run('assertCanAct', id, 'guest')
  await run('joinRoom', id, 'guest', 'wrong')
  await run('joinRoom', id, 'guest', code)
  await run('joinRoom', id, 'guest', code)
  await run('joinRoom', id, 'guest2', code)
  await run('assertCanAct', id, 'guest', 'host')
  await run('assertCanAct', id, 'guest', 'guest')
  await run('listMembers', id)
  await run('leaveRoom', id, 'guest')
  await run('joinRoom', id, 'guest2', code)
  await run('listMembers', id)
  await run('closeRoom', id)
  await run('listMembers', id)
  await run('joinRoom', id, 'guest')
}
const a = p.subscribe('X', (e) => seen.push(['a', e]))
const b = p.subscribe('X', (e) => seen.push(['b', e]))
await run('broadcast', 'X', { kind: 'update', payload: { n: 2 } })
a()
a()
await run('broadcast', 'X', { kind: 'next', payload: 'value' })
receive(p.channelFor('X'), 'other', 'raw', 42)
b()
await run('broadcast', 'X', { kind: 'final', payload: false })
console.log(JSON.stringify({ rows, messages, seen }))
