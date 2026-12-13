import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as thread from '@molecule/api-resource-thread'
import * as message from '@molecule/api-resource-message'
import * as review from '@molecule/api-resource-review'
import { mountEventTypeRoutes } from '@molecule/api-resource-event-type/mount.js'
import { mountMeetingRoutes } from '@molecule/api-resource-meeting/mount.js'
import * as booking from '@molecule/api-resource-booking'
import * as property from '@molecule/api-resource-property'

const users = {
  owner: '11111111-1111-4111-8111-111111111111',
  peer: '22222222-2222-4222-8222-222222222222',
  other: '33333333-3333-4333-8333-333333333333',
}

async function setupDb(resource, schema) {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  const entry = import.meta.resolve(`@molecule/api-resource-${resource}`)
  const file = new URL(`../src/__setup__/${schema}.sql`, entry)
  const raw = process.getBuiltinModule('node:fs').readFileSync(file, 'utf8')
  const translated = sqlite.translateDdlToSqlite(raw.replace(/^\s*--.*$/gm, ''))
  for (const statement of translated
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)) {
    try {
      await db.query(statement)
    } catch (error) {
      if (!(/^ALTER TABLE\b/i.test(statement) && /duplicate column/i.test(error.message)))
        throw error
    }
  }
  return pool
}

function makeRouter() {
  const routes = []
  const router = {
    async dispatch(method, path, actor, body = {}, query = {}) {
      const parts = path.split('/')
      for (const route of routes) {
        if (route.method !== method || route.parts.length !== parts.length) continue
        const params = {}
        const matched = route.parts.every((part, i) => {
          if (!part.startsWith(':')) return part === parts[i]
          params[part.slice(1)] = parts[i]
          return true
        })
        if (matched) return invoke(route.stack, { params, body, query, headers: {} }, actor)
      }
      throw new Error(`Unmatched reference route ${method} ${path}`)
    },
  }
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    router[method] = (path, ...stack) => routes.push({ method, parts: path.split('/'), stack })
  }
  return router
}

async function invoke(stack, request, actor) {
  const out = { status: 200, headers: {}, data: null }
  const res = {
    locals: actor ? { session: { userId: users[actor] } } : {},
    status(code) {
      out.status = code
      return this
    },
    setHeader(key, value) {
      out.headers[key] = value
      return this
    },
    set(headers) {
      Object.assign(out.headers, headers)
      return this
    },
    json(data) {
      out.data = data
      return this
    },
    end() {
      return this
    },
  }
  const run = async (index) => {
    const handler = stack[index]
    if (!handler) return
    let pending
    await handler(request, res, (error) => {
      if (error) throw error
      pending = run(index + 1)
      return pending
    })
    await pending
  }
  await run(0)
  return out
}

function mountDeclarative(router, resource) {
  for (const { method, path, handler } of resource.routes) {
    router[method](path, resource.requestHandlerMap[handler])
  }
}

const threadPath = '/threads/$created.id'
const messagePath = '/message-threads/$created.id'
const reviewPath = '/reviews/$created.id'
const bookingPath = '/bookings/$created.id'
const propertyPath = '/properties/$created.id'
const itemPath = '/$created.id/action-items/$item.id'

const startTime = '2026-06-08T10:00:00.000Z'
const bookingBody = {
  resourceType: 'room',
  resourceId: 'oak',
  startTime,
  duration: 60,
  notes: 'Window seat',
  metadata: { seats: 2 },
}
const reviewBody = { rating: 5, title: 'Quiet', body: 'Great for a meeting.' }
const eventBody = { name: 'Intro', slug: 'intro', duration_minutes: 30, buffer_after_minutes: 15 }

// Each step is replayed against the equivalent Ruby router with its own generated IDs.
const scenarios = {
  thread: [
    ['unauth', 'get', '/threads'],
    ['invalid', 'post', '/threads', 'owner', { title: '' }],
    [
      'created',
      'post',
      '/threads',
      'owner',
      { title: 'Topic', resourceType: 'room', resourceId: 'oak' },
    ],
    ['other', 'get', threadPath, 'peer'],
    ['listed', 'get', '/threads', 'owner', {}, { resourceType: 'room' }],
    ['message', 'post', `${threadPath}/messages`, 'owner', { body: 'First post' }],
    ['messages', 'get', `${threadPath}/messages`, 'owner'],
    ['unread', 'get', '/threads/unread', 'owner'],
    ['mark', 'post', `${threadPath}/read`, 'owner', { lastReadMessageId: '$message.id' }],
    ['read', 'get', '/threads/unread', 'owner'],
    ['edit', 'put', '/threads/messages/$message.id', 'owner', { body: 'Updated' }],
    ['closed', 'patch', threadPath, 'owner', { closed: true }],
    ['closedRejects', 'post', `${threadPath}/messages`, 'owner', { body: 'Too late' }],
    ['deleted', 'delete', threadPath, 'owner'],
    ['missing', 'get', threadPath, 'owner'],
  ],
  message: [
    ['unauth', 'get', '/message-threads'],
    ['self', 'post', '/message-threads', 'owner', { participantId: users.owner }],
    ['invalid', 'post', '/message-threads', 'owner', { participantId: 'bad' }],
    ['created', 'post', '/message-threads', 'owner', { participantId: users.peer }],
    ['reverse', 'post', '/message-threads', 'peer', { participantId: users.owner }],
    ['private', 'get', messagePath, 'other'],
    ['blank', 'post', `${messagePath}/messages`, 'owner', { body: '   ' }],
    [
      'sent',
      'post',
      `${messagePath}/messages`,
      'owner',
      { body: 'Hello', attachments: [{ url: 'https://files.test/doc', mime: 'text/plain' }] },
    ],
    ['emptyThread', 'post', '/message-threads', 'peer', { participantId: users.other }],
    ['threads', 'get', '/message-threads', 'peer', {}, { limit: '1' }],
    ['unread', 'get', '/message-threads/unread-count', 'peer'],
    ['badCursor', 'get', `${messagePath}/messages`, 'peer', {}, { before: 'bad' }],
    ['messageList', 'get', `${messagePath}/messages`, 'peer'],
    ['mark', 'post', `${messagePath}/read`, 'peer'],
    ['read', 'get', '/message-threads/unread-count', 'peer'],
    ['otherEdit', 'patch', '/message-threads/messages/$sent.id', 'peer', { body: 'No' }],
    ['edit', 'patch', '/message-threads/messages/$sent.id', 'owner', { body: 'Hello again' }],
    ['delete', 'delete', '/message-threads/messages/$sent.id', 'owner'],
    ['deletedMessage', 'get', `${messagePath}/messages`, 'peer'],
  ],
  review: [
    ['unauth', 'post', '/room/oak/reviews', null, reviewBody],
    ['invalid', 'post', '/room/oak/reviews', 'owner', { ...reviewBody, rating: 8 }],
    ['created', 'post', '/room/oak/reviews', 'owner', reviewBody],
    ['second', 'post', '/room/oak/reviews', 'peer', { ...reviewBody, rating: 2 }],
    ['listed', 'get', '/room/oak/reviews', null, {}, { sortBy: 'rating', sortDirection: 'asc' }],
    ['rating', 'get', '/room/oak/reviews/rating'],
    ['otherUpdate', 'put', reviewPath, 'peer', { rating: 1 }],
    ['helpful', 'post', `${reviewPath}/helpful`, 'peer'],
    ['repeatHelpful', 'post', `${reviewPath}/helpful`, 'peer'],
    ['updated', 'put', reviewPath, 'owner', { rating: 4 }],
    ['deleted', 'delete', reviewPath, 'owner'],
    ['missing', 'get', reviewPath],
  ],
  event_type: [
    ['unauth', 'get', '/'],
    ['invalid', 'post', '/', 'owner', { name: '', slug: 'Upper' }],
    ['created', 'post', '/', 'owner', eventBody],
    ['duplicate', 'post', '/', 'peer', eventBody],
    ['public', 'get', '/by-slug/intro'],
    ['private', 'get', '/$created.id', 'peer'],
    [
      'invalidRule',
      'put',
      '/availability/rules',
      'owner',
      [{ day_of_week: 1, start_minute: 620, end_minute: 600, timezone: 'UTC' }],
    ],
    [
      'rules',
      'put',
      '/availability/rules',
      'owner',
      [{ day_of_week: 1, start_minute: 600, end_minute: 720, timezone: 'UTC' }],
    ],
    ['invalidDate', 'get', '/by-slug/intro/availability', null, {}, { date: '2026-02-29' }],
    ['slots', 'get', '/by-slug/intro/availability', null, {}, { date: '2026-06-08' }],
    ['disabled', 'put', '/$created.id', 'owner', { is_active: false }],
    ['hidden', 'get', '/by-slug/intro'],
    ['listOwner', 'get', '/', 'owner'],
    ['deleted', 'delete', '/$created.id', 'owner'],
  ],
  meeting: [
    ['unauth', 'get', '/'],
    ['invalid', 'post', '/', 'owner', { title: '', attendees: [{ name: '', email: 'bad' }] }],
    [
      'created',
      'post',
      '/',
      'owner',
      {
        title: 'Planning',
        scheduled_at: startTime,
        attendees: [{ name: 'Jo', email: 'jo@example.test' }],
      },
    ],
    ['private', 'get', '/$created.id', 'peer'],
    ['listed', 'get', '/', 'owner', {}, { status: 'scheduled' }],
    [
      'duration',
      'put',
      '/$created.id',
      'owner',
      { status: 'completed', started_at: startTime, ended_at: '2026-06-08T10:17:30.000Z' },
    ],
    [
      'item',
      'post',
      '/$created.id/action-items',
      'owner',
      { description: 'Send notes', due_date: '2026-06-09' },
    ],
    ['itemPrivate', 'get', '/$created.id/action-items', 'peer'],
    ['itemUpdate', 'put', itemPath, 'owner', { is_completed: true }],
    ['items', 'get', '/$created.id/action-items', 'owner'],
    ['itemDelete', 'delete', itemPath, 'owner'],
    ['deleted', 'delete', '/$created.id', 'owner'],
  ],
  booking: [
    ['unauth', 'get', '/bookings'],
    ['missingFields', 'post', '/bookings', 'owner', {}],
    ['badDuration', 'post', '/bookings', 'owner', { ...bookingBody, duration: 0 }],
    ['created', 'post', '/bookings', 'owner', bookingBody],
    ['conflict', 'post', '/bookings', 'peer', bookingBody],
    ['available', 'get', '/bookings/availability/room/oak', 'peer', {}, { date: '2026-06-08' }],
    ['forbidden', 'get', bookingPath, 'peer'],
    ['pendingComplete', 'post', `${bookingPath}/complete`, 'owner'],
    ['confirm', 'post', `${bookingPath}/confirm`, 'owner'],
    [
      'move',
      'put',
      `${bookingPath}/reschedule`,
      'owner',
      { startTime: '2026-06-08T12:00:00.000Z', duration: 30 },
    ],
    ['cancel', 'post', `${bookingPath}/cancel`, 'owner', { reason: 'Moved online' }],
    [
      'rebook',
      'post',
      '/bookings',
      'peer',
      { ...bookingBody, startTime: '2026-06-08T12:00:00.000Z' },
    ],
    ['listed', 'get', '/bookings', 'owner', {}, { status: 'cancelled' }],
  ],
  property: [
    ['unauth', 'post', '/properties'],
    ['invalid', 'post', '/properties', 'owner', { name: 'Oak' }],
    [
      'created',
      'post',
      '/properties',
      'owner',
      { name: ' Oak House ', addressLine1: ' Oak Lane ', city: 'York', countryCode: 'gb' },
    ],
    ['private', 'get', propertyPath, 'peer'],
    ['forbidden', 'patch', propertyPath, 'peer', { status: 'active' }],
    ['ownerList', 'get', '/properties', 'owner', {}, { status: 'draft' }],
    [
      'unit',
      'post',
      `${propertyPath}/units`,
      'owner',
      { name: 'Suite', floor: -1, maxOccupancy: 4 },
    ],
    ['photo', 'post', `${propertyPath}/photos`, 'owner', { url: ' https://photos.test/oak ' }],
    ['amenity', 'post', `${propertyPath}/amenities`, 'owner', { code: ' WIFI ', label: 'Wi-Fi' }],
    [
      'repeatAmenity',
      'post',
      `${propertyPath}/amenities`,
      'owner',
      { code: 'wifi', label: 'Other' },
    ],
    ['published', 'patch', propertyPath, 'owner', { status: 'active' }],
    ['units', 'get', `${propertyPath}/units`],
    ['photos', 'get', `${propertyPath}/photos`],
    ['amenities', 'get', `${propertyPath}/amenities`],
    ['deleted', 'delete', propertyPath, 'owner'],
    ['hidden', 'get', propertyPath],
  ],
}

function resolve(input, trace) {
  if (typeof input === 'string') {
    return input.replace(/\$(\w+)\.(\w+)/g, (_, step, field) => {
      const value = trace[step]?.data?.[field]
      if (value === undefined) throw new Error(`Missing reference ${step}.${field}`)
      return value
    })
  }
  if (Array.isArray(input)) return input.map((value) => resolve(value, trace))
  if (input && typeof input === 'object') {
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [key, resolve(value, trace)]),
    )
  }
  return input
}

const packages = {
  thread: [thread, 'threads'],
  message: [message, 'messages'],
  review: [review, 'reviews'],
  event_type: [null, 'event_types', mountEventTypeRoutes],
  meeting: [null, 'meetings', mountMeetingRoutes],
  booking: [booking, 'bookings'],
  property: [property, 'properties'],
}

const results = {}
for (const [name, steps] of Object.entries(scenarios)) {
  const [resource, schema, mount] = packages[name]
  const pool = await setupDb(name.replaceAll('_', '-'), schema)
  try {
    const router = makeRouter()
    if (mount) mount(router)
    else mountDeclarative(router, resource)
    const trace = {}
    for (const [label, method, path, actor, body, query] of steps) {
      trace[label] = await router.dispatch(
        method,
        resolve(path, trace),
        actor,
        resolve(body, trace),
        query,
      )
    }
    results[name] = { steps, trace }
  } finally {
    await pool.end()
  }
}
console.log(JSON.stringify(results))
