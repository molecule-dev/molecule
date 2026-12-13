import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const dir = process.argv[2]
const report = process.argv[3]

const pkg = JSON.parse(readFileSync('../../../packages/app/bonds/realtime/socketio/package.json'))
const expectedClient = pkg.dependencies['socket.io-client']
const expectedServer = pkg.devDependencies['socket.io']

assert.equal(
  JSON.parse(readFileSync(join(dir, 'socket.io-client', 'package.json'))).version,
  expectedClient,
)
assert.equal(
  JSON.parse(readFileSync(join(dir, 'socket.io', 'package.json'))).version,
  expectedServer,
)

const requireFromDir = createRequire(join(dir, 'socket.io', 'package.json'))
const { Server } = requireFromDir('socket.io')

const clientBundle = readFileSync(join(dir, 'socket.io-client/dist/socket.io.min.js'))

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
}

let activeSockets = new Set()
let joinCount = new Map()

const httpServer = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders).end()
    return
  }
  if (url.pathname === '/socket.io-client.js') {
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/javascript' })
      .end(clientBundle)
    return
  }
  if (url.pathname === '/drop-transport') {
    for (const sock of activeSockets) {
      sock.conn.close()
    }
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
      .end('{"dropped":true}')
    return
  }
  if (url.pathname === '/stats') {
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
      .end(JSON.stringify({ joins: Object.fromEntries(joinCount) }))
    return
  }
})

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
})

const roomMembers = new Map()

io.on('connection', (socket) => {
  activeSockets.add(socket)
  const joined = new Set()

  socket.on('molecule:join', ({ room }) => {
    if (room === 'secret-denied') {
      socket.emit('molecule:join-denied', {
        room,
        reason: 'Denied for Bearer secret-jwt-999 at https://user:pw@api.test/room?token=xyz',
      })
      return
    }
    socket.join(room)
    joined.add(room)
    joinCount.set(room, (joinCount.get(room) ?? 0) + 1)
    let members = roomMembers.get(room)
    if (!members) {
      members = new Map()
      roomMembers.set(room, members)
    }
    members.set(socket.id, {
      clientId: socket.id,
      metadata: { account: socket.handshake.auth?.account ?? 'anon' },
    })
    socket.emit('molecule:joined', { room })
    io.to(room).emit('molecule:presence', {
      room,
      presence: [...members.values()],
    })
  })

  socket.on('molecule:leave', ({ room }) => {
    socket.leave(room)
    joined.delete(room)
    const members = roomMembers.get(room)
    if (members) {
      members.delete(socket.id)
      io.to(room).emit('molecule:presence', {
        room,
        presence: [...members.values()],
      })
    }
    socket.emit('molecule:left', { room })
  })

  socket.on('molecule:room-send', ({ room, event, data }) => {
    if (!joined.has(room)) return
    io.to(room).emit(event, data)
  })

  socket.on('disconnect', () => {
    activeSockets.delete(socket)
    for (const room of joined) {
      const members = roomMembers.get(room)
      if (members) {
        members.delete(socket.id)
        io.to(room).emit('molecule:presence', {
          room,
          presence: [...members.values()],
        })
      }
    }
  })
})

httpServer.listen(0, '127.0.0.1')
await once(httpServer, 'listening')

try {
  const args = [
    'test',
    '--no-pub',
    '--platform',
    'chrome',
    '--dart-define=REALTIME_ORIGIN=http://127.0.0.1:' + httpServer.address().port,
  ]
  if (report) args.push('--file-reporter=json:' + report)
  args.push('test/realtime_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  io.close()
  httpServer.closeAllConnections()
  httpServer.close()
}
