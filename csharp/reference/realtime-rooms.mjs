import { setStore } from '@molecule/api-database'
import { setProvider as setRealtimeProvider } from '@molecule/api-realtime'
import {
  assertCanAct,
  broadcast,
  channelFor,
  closeRoom,
  createRoom,
  InvalidJoinCodeError,
  joinRoom,
  leaveRoom,
  listMembers,
  RoomCapacityExceededError,
  RoomNotFoundError,
  subscribe,
  UnauthorizedRoomActionError,
} from '@molecule/api-realtime-rooms'

const tables = {
  realtime_rooms: [],
  realtime_room_members: [],
}

function matches(row, where = []) {
  return where.every((cond) => cond.operator === '=' && row[cond.field] === cond.value)
}

setStore({
  async findOne(table, where) {
    return tables[table].find((row) => matches(row, where)) ?? null
  },
  async findMany(table, options = {}) {
    const rows = tables[table].filter((row) => matches(row, options.where))
    if (options.orderBy?.[0]?.field === 'joined_at') {
      rows.sort((a, b) => new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime())
    }
    return rows
  },
  async count(table, where) {
    return tables[table].filter((row) => matches(row, where)).length
  },
  async create(table, data) {
    const row = { ...data }
    tables[table].push(row)
    return { data: row, affected: 1 }
  },
  async deleteMany(table, where) {
    const before = tables[table].length
    tables[table] = tables[table].filter((row) => !matches(row, where))
    return { affected: before - tables[table].length }
  },
})

const listeners = []
setRealtimeProvider({
  async broadcast(channel, kind, data) {
    for (const fn of listeners) fn(channel, 'server', kind, data)
  },
  onMessage(fn) {
    listeners.push(fn)
  },
})

const room = await createRoom({
  id: 'room-1',
  kind: 'quiz-session',
  ownerId: 'host-1',
  capacity: 2,
  joinCode: 'SECRET',
})

let badCode = null
try {
  await joinRoom('room-1', 'guest-1', 'WRONG')
} catch (err) {
  badCode = err instanceof InvalidJoinCodeError ? err.message : null
}

const g1 = await joinRoom('room-1', 'guest-1', 'SECRET')
const g1Again = await joinRoom('room-1', 'guest-1', 'SECRET')

let fullErr = null
try {
  await joinRoom('room-1', 'guest-2', 'SECRET')
} catch (err) {
  fullErr = err instanceof RoomCapacityExceededError ? err.message : null
}

let guestAsHostErr = null
try {
  await assertCanAct('room-1', 'guest-1', 'host')
} catch (err) {
  guestAsHostErr = err instanceof UnauthorizedRoomActionError ? err.message : null
}

let outsiderErr = null
try {
  await assertCanAct('room-1', 'stranger')
} catch (err) {
  outsiderErr = err instanceof UnauthorizedRoomActionError ? err.message : null
}

const hostCheck = await assertCanAct('room-1', 'host-1', 'host')
const guestCheck = await assertCanAct('room-1', 'guest-1', 'guest')
const membersBeforeLeave = await listMembers('room-1')

const received = []
const unsub = subscribe('room-1', (evt) =>
  received.push({ roomId: evt.roomId, kind: evt.kind, payload: evt.payload }),
)
await broadcast('room-1', {
  kind: 'question-asked',
  payload: { q: 1 },
  sentAt: new Date('2026-05-01T12:00:00Z'),
})
unsub()
unsub()
await broadcast('room-1', {
  kind: 'after-unsub',
  payload: { q: 2 },
  sentAt: new Date('2026-05-01T12:01:00Z'),
})

await leaveRoom('room-1', 'guest-1')
const membersAfterLeave = await listMembers('room-1')

await closeRoom('room-1')
let missingErr = null
try {
  await joinRoom('room-1', 'guest-3', 'SECRET')
} catch (err) {
  missingErr = err instanceof RoomNotFoundError ? err.message : null
}

process.stdout.write(
  JSON.stringify({
    channel: channelFor('room-1'),
    room: {
      id: room.id,
      kind: room.kind,
      ownerId: room.ownerId,
      capacity: room.capacity,
      joinCode: room.joinCode,
      isPublic: room.isPublic,
    },
    badCode,
    g1Role: g1.role,
    g1Idempotent: g1Again.userId === g1.userId && g1Again.role === g1.role,
    fullErr,
    guestAsHostErr,
    outsiderErr,
    hostRole: hostCheck.role,
    guestRole: guestCheck.role,
    membersBeforeLeave: membersBeforeLeave.map((m) => ({ userId: m.userId, role: m.role })),
    received,
    membersAfterLeave: membersAfterLeave.map((m) => ({ userId: m.userId, role: m.role })),
    missingErr,
  }),
)
