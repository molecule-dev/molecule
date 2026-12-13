import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const kind = process.argv[2]

const silentLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}
bond('logger', silentLogger)

const tick = () => new Promise((r) => setTimeout(r, 5))

async function applySetupSql(pool, pkgName) {
  const dir = join(__dirname, 'node_modules', '@molecule', pkgName, 'src', '__setup__')
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8')
    const translated = translateDdlToSqlite(raw)
    const stripped = translated
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n')
    for (const stmt of stripped.split(';')) {
      const sql = stmt.trim()
      if (!sql) continue
      try {
        await pool.query(sql)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already exists|duplicate column name/i.test(msg)) throw err
      }
    }
  }
}

async function invokeHandler(
  handler,
  { params = {}, body = {}, query = {}, session = undefined, locals = {} } = {},
) {
  const result = { status: 200, headers: {}, body: null }
  const req = { params, body, query, headers: {}, ip: '127.0.0.1' }
  const res = {
    locals: { ...locals, session },
    setHeader(k, v) {
      result.headers[k] = String(v)
    },
    status(code) {
      result.status = code
      return this
    },
    json(data) {
      result.body = data
      return this
    },
    send(data) {
      result.body = data
      return this
    },
    end() {
      return this
    },
  }
  await handler(req, res)
  return result
}

async function invokeRouter(
  router,
  method,
  routePath,
  { params = {}, body = {}, query = {}, session = undefined } = {},
) {
  const layer = router.stack.find(
    (s) => s.route && s.route.methods[method.toLowerCase()] && s.route.path === routePath,
  )
  if (!layer) {
    throw new Error(`Route not found: ${method} ${routePath}`)
  }
  const result = { status: 200, headers: {}, body: null }
  const req = { params, body, query, headers: {}, ip: '127.0.0.1' }
  const res = {
    locals: { session },
    setHeader(k, v) {
      result.headers[k] = String(v)
    },
    status(code) {
      result.status = code
      return this
    },
    json(data) {
      result.body = data
      return this
    },
    send(data) {
      result.body = data
      return this
    },
    end() {
      return this
    },
  }
  for (const sub of layer.route.stack) {
    let proceed = false
    await sub.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  return result
}

async function runReadings() {
  const mod = await import('@molecule/api-resource-readings')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-readings')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const router = mod.createReadingsRouter()
  const out = {}

  out.unauthPost = await invokeRouter(router, 'post', '/', {
    body: { sensor_id: 's1', metric: 'temp', value: 21.5 },
  })
  out.unauthGet = await invokeRouter(router, 'get', '/', {})
  out.badBody = await invokeRouter(router, 'post', '/', {
    body: { sensor_id: '', metric: 'temp', value: 'hot' },
    session: { userId: userA },
  })
  out.badDate = await invokeRouter(router, 'post', '/', {
    body: { sensor_id: 's1', metric: 'temp', value: 20, recorded_at: '2025-02-29' },
    session: { userId: userA },
  })
  out.badBulkEmpty = await invokeRouter(router, 'post', '/bulk', {
    body: { readings: [] },
    session: { userId: userA },
  })
  out.badQuery = await invokeRouter(router, 'get', '/', {
    query: { granularity: 'weekly' },
    session: { userId: userA },
  })

  out.single = await invokeRouter(router, 'post', '/', {
    body: {
      sensor_id: 'sensor-1',
      metric: 'temperature',
      value: 22.5,
      unit: 'C',
      recorded_at: '2026-06-01T10:02:00.000Z',
      metadata: { room: 'lab' },
    },
    session: { userId: userA },
  })

  out.bulk = await invokeRouter(router, 'post', '/bulk', {
    body: {
      readings: [
        {
          sensor_id: 'sensor-1',
          metric: 'temperature',
          value: 24.5,
          unit: 'C',
          recorded_at: '2026-06-01T10:04:00.000Z',
        },
        {
          sensor_id: 'sensor-1',
          metric: 'temperature',
          value: 26,
          unit: 'C',
          recorded_at: '2026-06-01T10:12:00.000Z',
        },
        {
          sensor_id: 'sensor-2',
          metric: 'humidity',
          value: 55,
          unit: '%',
          recorded_at: '2026-06-01T11:05:00.000Z',
        },
      ],
    },
    session: { userId: userA },
  })

  // User B reading for isolation check
  await invokeRouter(router, 'post', '/', {
    body: {
      sensor_id: 'sensor-1',
      metric: 'temperature',
      value: 99,
      recorded_at: '2026-06-01T10:03:00.000Z',
    },
    session: { userId: userB },
  })

  out.listAllA = await invokeRouter(router, 'get', '/', { query: {}, session: { userId: userA } })
  out.listBySensor = await invokeRouter(router, 'get', '/', {
    query: { sensor_id: 'sensor-1', metric: 'temperature' },
    session: { userId: userA },
  })
  out.listRange = await invokeRouter(router, 'get', '/', {
    query: { from: '2026-06-01T10:03:00.000Z', to: '2026-06-01T10:15:00.000Z' },
    session: { userId: userA },
  })
  out.listLimited = await invokeRouter(router, 'get', '/', {
    query: { limit: '2' },
    session: { userId: userA },
  })
  out.listB = await invokeRouter(router, 'get', '/', { query: {}, session: { userId: userB } })
  out.countA = await mod.countReadings(userA)
  out.countB = await mod.countReadings(userB)

  await pool.end()
  return out
}

async function runStatusPage() {
  const mod = await import('@molecule/api-resource-status-page')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-status-page')

  const admin = { userId: '11111111-1111-4111-8111-111111111111', role: 'admin' }
  const user = { userId: '22222222-2222-4222-8222-222222222222' }
  const adminMw = mod.requireAdmin()
  const cfg = mod.resource

  async function callStatus(
    handlerFactory,
    { adminOnly = false, params = {}, body = {}, query = {}, session = undefined } = {},
  ) {
    const req = { params, body, query, headers: {} }
    const res = { locals: { session } }
    if (adminOnly) {
      let mwErr = null
      await adminMw(req, res, (err) => {
        if (err) mwErr = err
      })
      if (mwErr) {
        return {
          status: mwErr.statusCode ?? 403,
          body: { error: mwErr.message, errorKey: mwErr.errorKey },
        }
      }
    }
    const r = await handlerFactory(cfg)(req, res)
    return { status: r.statusCode, body: r.body }
  }

  const out = {}
  out.statusEmpty = await callStatus(mod.handlers.getStatus)

  out.createUnauth = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'API', url: 'https://api.example.com' },
  })
  out.createNonAdmin = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'API', url: 'https://api.example.com' },
    session: user,
  })
  out.createBadUrl = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'API', url: 'https://user:pass@api.example.com' },
    session: admin,
  })
  out.createFtpUrl = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'FTP', url: 'ftp://files.example.com' },
    session: admin,
  })

  const svcApi = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'API', url: 'https://api.example.com/health', groupName: 'Core' },
    session: admin,
  })
  out.svcApi = svcApi
  const apiId = svcApi.body.props.id

  const svcWeb = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'Web', url: 'https://www.example.com', method: 'HEAD', expectedStatus: 204 },
    session: admin,
  })
  out.svcWeb = svcWeb
  const webId = svcWeb.body.props.id

  const svcDisabled = await callStatus(mod.handlers.createService, {
    adminOnly: true,
    body: { name: 'Staging', url: 'https://staging.example.com', enabled: false },
    session: admin,
  })
  out.svcDisabled = svcDisabled

  // Insert checks: API up, Web up -> operational
  await pool.query(
    `INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES ($1, $2, $3, $4, $5, $6)`,
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', apiId, 'up', 200, 42, '2026-06-01T10:00:00.000Z'],
  )
  await pool.query(
    `INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES ($1, $2, $3, $4, $5, $6)`,
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', webId, 'up', 204, 18, '2026-06-01T10:00:00.000Z'],
  )
  out.statusOperational = await callStatus(mod.handlers.getStatus)

  // Newer degraded check on Web -> overall degraded
  await pool.query(
    `INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "checkedAt") VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      webId,
      'degraded',
      204,
      950,
      '2026-06-01T10:05:00.000Z',
    ],
  )
  out.statusDegraded = await callStatus(mod.handlers.getStatus)

  // Newer down check on API -> overall down
  await pool.query(
    `INSERT INTO "checks" ("id", "serviceId", "status", "httpStatus", "latencyMs", "error", "checkedAt") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      apiId,
      'down',
      503,
      120,
      'Service Unavailable',
      '2026-06-01T10:10:00.000Z',
    ],
  )
  out.statusDown = await callStatus(mod.handlers.getStatus)

  out.listServices = await callStatus(mod.handlers.listServices)
  out.getServiceApi = await callStatus(mod.handlers.getService, { params: { id: apiId } })
  out.getServiceMissing = await callStatus(mod.handlers.getService, {
    params: { id: '99999999-9999-4999-8999-999999999999' },
  })

  out.updateNonAdmin = await callStatus(mod.handlers.updateService, {
    adminOnly: true,
    params: { id: apiId },
    body: { name: 'Hacked' },
    session: user,
  })
  out.updateApi = await callStatus(mod.handlers.updateService, {
    adminOnly: true,
    params: { id: apiId },
    body: { name: 'API Primary', timeoutMs: 5000 },
    session: admin,
  })

  // Incidents
  out.incBadService = await callStatus(mod.handlers.createIncident, {
    adminOnly: true,
    body: {
      serviceId: '99999999-9999-4999-8999-999999999999',
      title: 'Missing',
      severity: 'major',
      status: 'investigating',
      startedAt: '2026-06-01T10:10:00.000Z',
    },
    session: admin,
  })
  const inc1 = await callStatus(mod.handlers.createIncident, {
    adminOnly: true,
    body: {
      serviceId: apiId,
      title: 'API 503 outage',
      description: 'Investigating upstream timeout',
      severity: 'critical',
      status: 'investigating',
      startedAt: '2026-06-01T10:10:00.000Z',
    },
    session: admin,
  })
  out.inc1 = inc1

  const inc2 = await callStatus(mod.handlers.createIncident, {
    adminOnly: true,
    body: {
      serviceId: webId,
      title: 'Slow responses',
      severity: 'minor',
      status: 'monitoring',
      startedAt: '2026-06-01T10:05:00.000Z',
    },
    session: admin,
  })
  out.inc2 = inc2

  out.listIncAll = await callStatus(mod.handlers.listIncidents)
  out.listIncFiltered = await callStatus(mod.handlers.listIncidents, {
    query: { status: 'investigating' },
  })

  out.resolveInc1 = await callStatus(mod.handlers.updateIncident, {
    adminOnly: true,
    params: { id: inc1.body.props.id },
    body: { status: 'resolved', resolvedAt: '2026-06-01T10:30:00.000Z' },
    session: admin,
  })

  // Uptime windows
  await pool.query(
    `INSERT INTO "uptimeWindows" ("id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', apiId, '24h', 99.5, 200, 199, 45.25],
  )
  await pool.query(
    `INSERT INTO "uptimeWindows" ("id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', webId, '24h', 100, 200, 200, 22.5],
  )
  out.uptimeAll = await callStatus(mod.handlers.getUptime)
  out.uptimeApi = await callStatus(mod.handlers.getUptime, { query: { serviceId: apiId } })

  // Delete cascades
  out.deleteNonAdmin = await callStatus(mod.handlers.deleteService, {
    adminOnly: true,
    params: { id: apiId },
    session: user,
  })
  out.deleteApi = await callStatus(mod.handlers.deleteService, {
    adminOnly: true,
    params: { id: apiId },
    session: admin,
  })
  out.getApiAfterDel = await callStatus(mod.handlers.getService, { params: { id: apiId } })
  out.uptimeAfterDel = await callStatus(mod.handlers.getUptime, { query: { serviceId: apiId } })

  await pool.end()
  return out
}

async function runTag() {
  const mod = await import('@molecule/api-resource-tag')
  const pool = createPool({ path: ':memory:' })
  await pool.query('PRAGMA foreign_keys = ON')
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-tag')

  const admin = { userId: '11111111-1111-4111-8111-111111111111', isAdmin: true }
  const userA = { userId: '22222222-2222-4222-8222-222222222222' }
  const userB = { userId: '33333333-3333-4333-8333-333333333333' }
  const proj1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const proj2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
  const out = {}

  mod.clearTagOwnershipResolvers()

  out.createUnauth = await invokeHandler(mod.create, { body: { name: 'TypeScript' } })
  out.createNonAdmin = await invokeHandler(mod.create, {
    body: { name: 'TypeScript' },
    session: userA,
  })
  out.createEmpty = await invokeHandler(mod.create, { body: { name: '   ' }, session: admin })
  out.createInvalid = await invokeHandler(mod.create, { body: { name: '!!!' }, session: admin })

  const tTs = await invokeHandler(mod.create, {
    body: { name: 'TypeScript', color: '#3178c6', description: 'Typed JS' },
    session: admin,
  })
  out.tTs = tTs

  const tTsDup = await invokeHandler(mod.create, {
    body: { name: 'TypeScript' },
    session: admin,
  })
  out.tTsDup = tTsDup

  const tRust = await invokeHandler(mod.create, {
    body: { name: 'Rust', color: '#dea584' },
    session: admin,
  })
  out.tRust = tRust

  out.list = await invokeHandler(mod.list, {})
  out.readTs = await invokeHandler(mod.read, { params: { id: tTs.body.id } })
  out.readMissing = await invokeHandler(mod.read, {
    params: { id: '99999999-9999-4999-8999-999999999999' },
  })

  out.updateNonAdmin = await invokeHandler(mod.update, {
    params: { id: tTs.body.id },
    body: { description: 'Nope' },
    session: userA,
  })
  out.updateAdmin = await invokeHandler(mod.update, {
    params: { id: tTs.body.id },
    body: { description: 'TypeScript language' },
    session: admin,
  })

  // Fail-closed before resolver
  out.addNoResolver = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: tTs.body.id },
    session: userA,
  })

  mod.registerTagOwnershipResolver('project', ({ resourceId, userId }) => {
    return (resourceId === proj1 || resourceId === proj2) && userId === userA.userId
  })

  out.addNonOwner = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: tTs.body.id },
    session: userB,
  })
  out.addMissingTagId = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: {},
    session: userA,
  })
  out.addUnknownTag = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: '99999999-9999-4999-8999-999999999999' },
    session: userA,
  })

  out.addTsP1 = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: tTs.body.id },
    session: userA,
  })
  out.addTsP1Dup = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: tTs.body.id },
    session: userA,
  })
  await tick()
  out.addTsP2 = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj2 },
    body: { tagId: tTs.body.id },
    session: userA,
  })
  out.addRustP1 = await invokeHandler(mod.addTag, {
    params: { resourceType: 'project', resourceId: proj1 },
    body: { tagId: tRust.body.id },
    session: userA,
  })

  out.popular = await invokeHandler(mod.popular, { query: { limit: '10' } })
  out.bySlugAll = await invokeHandler(mod.getBySlug, { params: { slug: 'typescript' }, query: {} })
  out.bySlugFiltered = await invokeHandler(mod.getBySlug, {
    params: { slug: 'typescript' },
    query: { resourceType: 'article' },
  })
  out.bySlugMissing = await invokeHandler(mod.getBySlug, { params: { slug: 'nope' }, query: {} })

  out.removeNonOwner = await invokeHandler(mod.removeTag, {
    params: { resourceType: 'project', resourceId: proj1, tagId: tRust.body.id },
    session: userB,
  })
  out.removeOwner = await invokeHandler(mod.removeTag, {
    params: { resourceType: 'project', resourceId: proj1, tagId: tRust.body.id },
    session: userA,
  })
  out.removeMissingAssoc = await invokeHandler(mod.removeTag, {
    params: { resourceType: 'project', resourceId: proj1, tagId: tRust.body.id },
    session: userA,
  })

  out.deleteNonAdmin = await invokeHandler(mod.del, {
    params: { id: tTsDup.body.id },
    session: userA,
  })
  out.deleteAdmin = await invokeHandler(mod.del, { params: { id: tTsDup.body.id }, session: admin })
  out.readAfterDel = await invokeHandler(mod.read, { params: { id: tTsDup.body.id } })

  mod.clearTagOwnershipResolvers()
  await pool.end()
  return out
}

async function runTemplate() {
  const mod = await import('@molecule/api-resource-template')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-template')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const out = {}

  out.unauth = await invokeHandler(mod.create, { body: {} })
  out.badSlug = await invokeHandler(mod.create, {
    body: { resourceType: 'doc', slug: 'BAD SLUG', name: 'X', snapshot: {} },
    session: { userId: userA },
  })

  const privTpl = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      slug: 'private-memo',
      name: 'Private Memo',
      description: 'Internal template',
      snapshot: { title: 'Memo: {{topic}}', owner: '{{author}}', count: 3, flags: ['{{env}}'] },
      variables: [
        { name: 'topic', required: true },
        { name: 'author', defaultValue: 'Anonymous' },
        { name: 'env', defaultValue: 'prod' },
      ],
      tags: ['internal', 'memo'],
      isPublic: false,
    },
    session: { userId: userA },
  })
  out.privTpl = privTpl
  await tick()

  const pubTpl = await invokeHandler(mod.create, {
    body: {
      resourceType: 'doc',
      slug: 'meeting-notes',
      name: 'Meeting Notes',
      snapshot: {
        heading: 'Notes for {{ project }}',
        attendees: ['{{host}}', '{{guest}}'],
        done: false,
      },
      variables: [
        { name: 'project', defaultValue: 'General' },
        { name: 'host', required: true },
        { name: 'secret_code', required: true },
      ],
      tags: ['meeting', 'public'],
      isPublic: true,
    },
    session: { userId: userA },
  })
  out.pubTpl = pubTpl

  out.dupConflict = await invokeHandler(mod.create, {
    body: { resourceType: 'doc', slug: 'meeting-notes', name: 'Dup', snapshot: {} },
    session: { userId: userB },
  })

  // Visibility & filtering
  out.listA = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })
  out.listB = await invokeHandler(mod.list, { query: {}, session: { userId: userB } })
  out.listBAskingA = await invokeHandler(mod.list, {
    query: { createdBy: userA },
    session: { userId: userB },
  })
  out.listAPublicOnly = await invokeHandler(mod.list, {
    query: { publicOnly: 'true' },
    session: { userId: userA },
  })
  out.listTagFilter = await invokeHandler(mod.list, {
    query: { tags: 'memo' },
    session: { userId: userA },
  })

  out.readPrivA = await invokeHandler(mod.read, {
    params: { id: privTpl.body.id },
    session: { userId: userA },
  })
  out.readPrivB = await invokeHandler(mod.read, {
    params: { id: privTpl.body.id },
    session: { userId: userB },
  })
  out.readPubB = await invokeHandler(mod.read, {
    params: { id: pubTpl.body.id },
    session: { userId: userB },
  })

  out.updatePubB = await invokeHandler(mod.update, {
    params: { id: pubTpl.body.id },
    body: { name: 'Hijacked' },
    session: { userId: userB },
  })
  out.updatePubA = await invokeHandler(mod.update, {
    params: { id: pubTpl.body.id },
    body: { name: 'Meeting Notes v2' },
    session: { userId: userA },
  })
  out.updateNoopA = await invokeHandler(mod.update, {
    params: { id: pubTpl.body.id },
    body: {},
    session: { userId: userA },
  })

  out.instPrivB = await invokeHandler(mod.instantiate, {
    params: { id: privTpl.body.id },
    body: { variables: { topic: 'Secret' } },
    session: { userId: userB },
  })
  out.instPubB = await invokeHandler(mod.instantiate, {
    params: { id: pubTpl.body.id },
    body: { variables: { host: 'Alice', guest: null } },
    session: { userId: userB },
  })
  out.instBadVars = await invokeHandler(mod.instantiate, {
    params: { id: pubTpl.body.id },
    body: { variables: { host: { nested: true } } },
    session: { userId: userB },
  })

  out.deleteB = await invokeHandler(mod.del, {
    params: { id: pubTpl.body.id },
    session: { userId: userB },
  })
  out.deleteA = await invokeHandler(mod.del, {
    params: { id: pubTpl.body.id },
    session: { userId: userA },
  })
  out.readAfterDel = await invokeHandler(mod.read, {
    params: { id: pubTpl.body.id },
    session: { userId: userA },
  })

  await pool.end()
  return out
}

async function runStreak() {
  const mod = await import('@molecule/api-streak')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-streak')

  const userA = '11111111-1111-4111-8111-111111111111'
  const out = {}
  mod.clearStreakConfigResolver()

  // Pure engine + persisted timeline
  const cfg = { activity_kind: 'lesson', reset_after_hours: 24, freezes_per_period: 1 }
  const t0 = new Date('2026-06-01T08:00:00.000Z')
  const tSame = new Date('2026-06-01T14:00:00.000Z')
  const tOld = new Date('2026-06-01T10:00:00.000Z')
  const tDay2 = new Date('2026-06-02T15:00:00.000Z')
  const tDay3 = new Date('2026-06-03T16:00:00.000Z')
  const tGapFreeze = new Date('2026-06-05T18:00:00.000Z') // 50h later -> consumes freeze
  const tGapReset = new Date('2026-06-07T20:00:00.000Z') // 50h later -> cap spent -> resets

  out.zeroBefore = await mod.getStreak(userA, 'lesson')
  out.r0 = await mod.recordActivity(userA, cfg, t0)
  out.rSame = await mod.recordActivity(userA, cfg, tSame)
  out.rOld = await mod.recordActivity(userA, cfg, tOld)
  out.rDay2 = await mod.recordActivity(userA, cfg, tDay2)
  out.rDay3 = await mod.recordActivity(userA, cfg, tDay3)
  out.rGapFreeze = await mod.recordActivity(userA, cfg, tGapFreeze)
  out.rGapReset = await mod.recordActivity(userA, cfg, tGapReset)

  out.auditFresh = await mod.auditStreak(userA, cfg, new Date('2026-06-08T10:00:00.000Z'))
  out.auditStale = await mod.auditStreak(userA, cfg, new Date('2026-06-10T00:00:00.000Z'))
  out.afterAudit = await mod.getStreak(userA, 'lesson')

  // HTTP routes (server-authoritative)
  out.httpUnauth = await invokeHandler(mod.read, { params: { activityKind: 'login' } })
  out.httpReadEmpty = await invokeHandler(mod.read, {
    params: { activityKind: 'login' },
    session: { userId: userA },
  })
  out.httpRecord = await invokeHandler(mod.record, {
    params: { activityKind: 'login' },
    body: { when: '2099-01-01T00:00:00.000Z', freezes_per_period: 99 },
    session: { userId: userA },
  })
  out.httpFreezeNoResolver = await invokeHandler(mod.freeze, {
    params: { activityKind: 'login' },
    session: { userId: userA },
  })

  mod.setStreakConfigResolver(() => ({ reset_after_hours: 24, freezes_per_period: 1 }))
  out.httpFreeze1 = await invokeHandler(mod.freeze, {
    params: { activityKind: 'login' },
    session: { userId: userA },
  })
  out.httpFreeze2Cap = await invokeHandler(mod.freeze, {
    params: { activityKind: 'login' },
    session: { userId: userA },
  })
  out.httpReadAfter = await invokeHandler(mod.read, {
    params: { activityKind: 'login' },
    session: { userId: userA },
  })

  mod.clearStreakConfigResolver()
  await pool.end()
  return out
}

async function runTrash() {
  const mod = await import('@molecule/api-trash')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-trash')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const admin = { userId: '99999999-9999-4999-8999-999999999999', role: 'admin' }
  const out = {}

  mod.clearRestoreCallbacks()

  out.unauth = await invokeHandler(mod.trash, {
    params: { resourceType: 'doc', resourceId: 'd1' },
    body: { snapshot: { title: 'A' } },
  })
  out.badTtl = await invokeHandler(mod.trash, {
    params: { resourceType: 'doc', resourceId: 'd1' },
    body: { snapshot: { title: 'A' }, ttlMs: -5 },
    session: { userId: userA },
  })

  const tr1 = await invokeHandler(mod.trash, {
    params: { resourceType: 'doc', resourceId: 'd1' },
    body: { snapshot: { id: 'd1', title: 'Doc One' }, reason: 'User deleted', ttlMs: 60_000 },
    session: { userId: userA },
  })
  out.tr1 = tr1
  await tick()

  const tr2 = await invokeHandler(mod.trash, {
    params: { resourceType: 'note', resourceId: 'n1' },
    body: { snapshot: { id: 'n1', body: 'Note One' } },
    session: { userId: userA },
  })
  out.tr2 = tr2
  await tick()

  const trB = await invokeHandler(mod.trash, {
    params: { resourceType: 'doc', resourceId: 'd2' },
    body: { snapshot: { id: 'd2', title: 'Bob Doc' } },
    session: { userId: userB },
  })
  out.trB = trB

  // Owner scoping & admin widening
  out.listA = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })
  out.listASpoofB = await invokeHandler(mod.list, {
    query: { userId: userB },
    session: { userId: userA },
  })
  out.listAdminAll = await invokeHandler(mod.list, {
    query: {},
    session: admin,
    locals: { trashAdmin: true },
  })
  out.listAdminFilterB = await invokeHandler(mod.list, {
    query: { userId: userB },
    session: admin,
    locals: { trashAdmin: true },
  })
  out.countA = await invokeHandler(mod.trashCount, { query: {}, session: { userId: userA } })
  out.countAdminAll = await invokeHandler(mod.trashCount, {
    query: {},
    session: admin,
    locals: { trashAdmin: true },
  })

  out.readOwn = await invokeHandler(mod.read, {
    params: { trashId: tr1.body.id },
    session: { userId: userA },
  })
  out.readOther = await invokeHandler(mod.read, {
    params: { trashId: tr1.body.id },
    session: { userId: userB },
  })
  out.readAdmin = await invokeHandler(mod.read, {
    params: { trashId: tr1.body.id },
    session: admin,
    locals: { trashAdmin: true },
  })

  // Restore
  out.restoreOther = await invokeHandler(mod.restore, {
    params: { trashId: tr1.body.id },
    session: { userId: userB },
  })
  out.restoreNoHandler = await invokeHandler(mod.restore, {
    params: { trashId: tr1.body.id },
    session: { userId: userA },
  })

  const restoredSnapshots = []
  mod.registerRestoreCallback('doc', async (snapshot, item) => {
    restoredSnapshots.push({ snapshot, resourceId: item.resourceId })
  })
  out.restoreOk = await invokeHandler(mod.restore, {
    params: { trashId: tr1.body.id },
    session: { userId: userA },
  })
  out.restoredSnapshots = restoredSnapshots
  out.restoreAgain = await invokeHandler(mod.restore, {
    params: { trashId: tr1.body.id },
    session: { userId: userA },
  })

  // Purge
  out.purgeOther = await invokeHandler(mod.purge, {
    params: { trashId: tr2.body.id },
    session: { userId: userB },
  })
  out.purgeOk = await invokeHandler(mod.purge, {
    params: { trashId: tr2.body.id },
    session: { userId: userA },
  })
  out.purgeAgain = await invokeHandler(mod.purge, {
    params: { trashId: tr2.body.id },
    session: { userId: userA },
  })

  out.listAActiveAfter = await invokeHandler(mod.list, { query: {}, session: { userId: userA } })
  out.listAIncludeInactive = await invokeHandler(mod.list, {
    query: { includeInactive: 'true' },
    session: { userId: userA },
  })

  // Direct retention & hard purge service methods
  const expRow = await mod.trashItem({
    resourceType: 'temp',
    resourceId: 't1',
    userId: userA,
    snapshot: { x: 1 },
    ttlMs: 1000,
  })
  out.purgeExpiredCount = await mod.purgeExpired(new Date(Date.now() + 60_000))
  out.purgeHardOk = await mod.purgeItemHard(expRow.id)
  out.deleteForResource = await mod.deleteTrashForResource('doc', 'd2')

  mod.clearRestoreCallbacks()
  await pool.end()
  return out
}

const runners = {
  readings: runReadings,
  'status-page': runStatusPage,
  tag: runTag,
  template: runTemplate,
  streak: runStreak,
  trash: runTrash,
}

if (!runners[kind]) {
  console.error(`Unknown kind: ${kind}`)
  process.exit(1)
}

const result = await runners[kind]()
process.stdout.write(JSON.stringify(result))
