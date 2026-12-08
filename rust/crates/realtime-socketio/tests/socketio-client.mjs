import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const [packageDirectory, address] = process.argv.slice(2)
const { io } = createRequire(import.meta.url)(packageDirectory)
const settings = { transports: ['websocket'], reconnection: false, autoConnect: false }
const allowed = io(`http://${address}`, { ...settings, auth: { membership: 'rust-allowed' } })
const denied = io(`http://${address}`, { ...settings, auth: { membership: 'rust-denied' } })

const next = (socket, event) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out awaiting ${event}`)), 3000)
    socket.once(event, (payload) => {
      clearTimeout(timer)
      resolve(payload)
    })
  })

try {
  const connected = Promise.all([next(allowed, 'connect'), next(denied, 'connect')])
  allowed.connect()
  denied.connect()
  await connected
  const refused = next(denied, 'molecule:join-denied')
  denied.emit('molecule:join', { room: 'rust-private' })
  assert.deepEqual(await refused, { room: 'rust-private', reason: 'denied' })
  const joined = next(allowed, 'molecule:joined')
  allowed.emit('molecule:join', { room: 'rust-private' })
  assert.deepEqual(await joined, { room: 'rust-private' })
  const received = next(allowed, 'rust-echo')
  let deniedDeliveries = 0
  denied.on('rust-echo', () => deniedDeliveries++)
  denied.emit('molecule:room-send', {
    room: 'rust-private',
    event: 'rust-echo',
    data: { from: 'denied' },
  })
  allowed.emit('molecule:room-send', {
    room: 'rust-private',
    event: 'rust-echo',
    data: { from: 'allowed' },
  })
  assert.deepEqual(await received, { from: 'allowed' })
  assert.equal(deniedDeliveries, 0)
  const left = next(allowed, 'molecule:left')
  allowed.emit('molecule:leave', { room: 'rust-private' })
  assert.deepEqual(await left, { room: 'rust-private' })
} finally {
  allowed.close()
  denied.close()
}
