import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [fixture, phase, owner, roomId, guest] = process.argv.slice(2)
let address
try {
  address = new URL(process.env.DATABASE_URL)
} catch {
  throw new Error('Configure the disposable local PostgreSQL database.')
}
assert.ok(['postgres:', 'postgresql:'].includes(address.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname))
assert.match(address.pathname, /^\/rust-[^/]+$/)
const overrides = new Set([
  'host',
  'hostaddr',
  'port',
  'database',
  'dbname',
  'service',
  'servicefile',
])
assert.ok(![...address.searchParams.keys()].some((name) => overrides.has(name.toLowerCase())))

const load = (name) => import(pathToFileURL(join(fixture, 'node_modules', name, 'dist/index.js')))
const { setPool, setStore } = await load('@molecule/api-database')
const { createPool, createStore } = await load('@molecule/api-database-postgresql')
const { createRoom, closeRoom, listMembers } = await load('@molecule/api-realtime-rooms')
const pool = createPool({ connectionString: address.href, max: 2 })
setPool(pool)
setStore(createStore(pool))

try {
  if (phase === 'seed') {
    const room = await createRoom({ kind: 'rust-published-room', ownerId: owner, capacity: 3 })
    assert.ok(room.id && room.isPublic)
    const [host] = await listMembers(room.id)
    assert.equal(host.userId, owner)
    assert.equal(host.role, 'host')
    process.stdout.write(JSON.stringify({ id: room.id }))
  } else {
    assert.equal(phase, 'verify')
    try {
      const members = await listMembers(roomId)
      assert.equal(members.length, 2)
      assert.deepEqual(Object.fromEntries(members.map(({ role, userId }) => [role, userId])), {
        host: owner,
        guest,
      })
    } finally {
      await closeRoom(roomId)
    }
    assert.deepEqual(await listMembers(roomId), [])
  }
} catch {
  console.error('Published realtime room fixture failed.')
  process.exitCode = 1
} finally {
  await pool.end()
}
