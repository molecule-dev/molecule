import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [fixture, phase, owner, roomId, guest, outsider] = process.argv.slice(2)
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
const { setProvider } = await load('@molecule/api-realtime')
const {
  assertCanAct,
  broadcast,
  channelFor,
  closeRoom,
  createRoom,
  joinRoom,
  leaveRoom,
  listMembers,
  subscribe,
} = await load('@molecule/api-realtime-rooms')
const pool = createPool({ connectionString: address.href, max: 2 })
setPool(pool)
setStore(createStore(pool))

try {
  if (phase === 'seed') {
    const room = await createRoom({
      kind: 'rust-published-room',
      ownerId: owner,
      capacity: 2,
      joinCode: 'rust-published-code',
    })
    assert.ok(room.id)
    assert.equal(room.isPublic, false)
    const [host] = await listMembers(room.id)
    assert.equal(host.userId, owner)
    assert.equal(host.role, 'host')
    process.stdout.write(JSON.stringify({ id: room.id }))
  } else {
    assert.equal(phase, 'verify')
    const errors = []
    const refused = async (operation) => {
      await assert.rejects(operation, (error) => {
        errors.push(error.message)
        return true
      })
    }
    const messages = []
    const unsubscribe = subscribe(roomId, (event) => messages.push(event))
    const handlers = []
    const frames = []
    setProvider({
      onMessage(handler) {
        handlers.push(handler)
      },
      async broadcast(channel, kind, data) {
        frames.push({ channel, kind, data })
        for (const handle of handlers) handle(channel, 'rust-fixture', kind, data)
      },
    })
    assert.equal(handlers.length, 1)
    try {
      const members = await listMembers(roomId)
      assert.equal(members.length, 2)
      assert.deepEqual(Object.fromEntries(members.map(({ role, userId }) => [role, userId])), {
        host: owner,
        guest,
      })
      await refused(() => joinRoom(roomId, outsider, 'rust-invalid-code'))
      await refused(() => joinRoom(roomId, outsider, 'rust-published-code'))
      await refused(() => assertCanAct(roomId, guest, 'host'))
      assert.equal((await assertCanAct(roomId, owner, 'host')).role, 'host')
      const event = await broadcast(roomId, {
        kind: 'rust-room-event',
        payload: { value: 'rust-room-payload' },
        sentAt: new Date('2026-06-01T07:30:00.000Z'),
      })
      assert.deepEqual(messages, [event])
      unsubscribe()
      unsubscribe()
      handlers[0](channelFor(roomId), 'rust-fixture', 'rust-after-unsubscribe', null)
      assert.equal(messages.length, 1)
      await leaveRoom(roomId, guest)
      await leaveRoom(roomId, guest)
      assert.deepEqual(
        (await listMembers(roomId)).map((member) => member.userId),
        [owner],
      )
      process.stdout.write(JSON.stringify({ event, frames, errors }))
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
