import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as workspace from '@molecule/api-resource-workspace'
import * as project from '@molecule/api-resource-project'
import * as template from '@molecule/api-resource-template'
import * as featureFlag from '@molecule/api-resource-feature-flag'
import * as statusPage from '@molecule/api-resource-status-page'
import * as subscriber from '@molecule/api-resource-subscriber'
import * as forumThread from '@molecule/api-resource-forum-thread'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_BASE = path.resolve(__dirname, '../../../packages/api/resources')

function translateDdl(sql) {
  return sql
    .replace(/DEFAULT\s+gen_random_uuid\(\)/gi, 'DEFAULT (lower(hex(randomblob(16))))')
    .replace(/\bnow\(\)/gi, "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
    .replace(/DEFAULT\s+current_timestamp\b/gi, "DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
    .replace(/::\s*jsonb/gi, '')
}

async function execSql(sql) {
  const translated = translateDdl(sql)
  for (const stmt of translated
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    await db.query(stmt)
  }
}

async function setupDb(sqlFiles) {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  for (const rel of sqlFiles) {
    await execSql(fs.readFileSync(path.join(PKG_BASE, rel), 'utf8'))
  }
  return pool
}

function makeRes(session = null) {
  const out = { status: 200, headers: {}, data: null, nextErr: null }
  const res = {
    locals: session ? { session } : {},
    status(n) {
      out.status = n
      return this
    },
    setHeader(k, v) {
      out.headers[k] = v
      return this
    },
    set(map) {
      Object.assign(out.headers, map)
      return this
    },
    json(data) {
      out.data = data
      return this
    },
    send(data) {
      out.data = data
      return this
    },
    end() {
      out.data = null
      return this
    },
  }
  return { res, out }
}

async function callHandler(fn, { params = {}, query = {}, body = {}, session = null } = {}) {
  const { res, out } = makeRes(session)
  await fn({ params, query, body, headers: {} }, res)
  return { status: out.status, headers: out.headers, data: out.data }
}

async function dispatchRouter(
  router,
  method,
  reqPath,
  { query = {}, body = {}, session = null } = {},
) {
  const qs = new URLSearchParams(query).toString()
  const url = qs ? `${reqPath}?${qs}` : reqPath
  const req = {
    method: method.toUpperCase(),
    url,
    originalUrl: url,
    baseUrl: '',
    path: reqPath,
    params: {},
    query: { ...query },
    body,
    headers: {},
    get(name) {
      return this.headers[name.toLowerCase()]
    },
  }
  const { res, out } = makeRes(session)
  await new Promise((resolve) => {
    const done = () => resolve()
    const origJson = res.json.bind(res)
    const origSend = res.send.bind(res)
    const origEnd = res.end.bind(res)
    res.json = (d) => {
      origJson(d)
      done()
      return res
    }
    res.send = (d) => {
      origSend(d)
      done()
      return res
    }
    res.end = () => {
      origEnd()
      done()
      return res
    }
    router(req, res, (err) => {
      if (err) {
        out.status = err.statusCode || 500
        out.data = { error: err.message }
      }
      done()
    })
  })
  return { status: out.status, headers: out.headers, data: out.data }
}

const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const U3 = '33333333-3333-4333-8333-333333333333'
const MISSING_UUID = '99999999-9999-4999-8999-999999999999'

async function runWorkspace() {
  const pool = await setupDb(['workspace/src/__setup__/workspaces.sql'])
  await execSql('CREATE TABLE IF NOT EXISTS "users" ("id" UUID PRIMARY KEY, "email" TEXT NOT NULL)')
  await db.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2), ($3, $4), ($5, $6)', [
    U1,
    'owner@example.test',
    U2,
    'bob@example.test',
    U3,
    'carol@example.test',
  ])
  const h = workspace.requestHandlerMap
  const s1 = { userId: U1 }
  const s2 = { userId: U2 }
  const s3 = { userId: U3 }
  const trace = {}

  trace.unauth = await callHandler(h.create, { body: { name: 'Acme' } })
  trace.invalidCreate = await callHandler(h.create, {
    body: { name: '', slug: 'BAD SLUG' },
    session: s1,
  })
  trace.c1 = await callHandler(h.create, { body: { name: 'Acme Corp' }, session: s1 })
  const wsId = trace.c1.data.id
  trace.c2 = await callHandler(h.create, { body: { name: 'Acme Corp' }, session: s1 })
  trace.slugTaken = await callHandler(h.create, {
    body: { name: 'Other', slug: 'acme-corp' },
    session: s1,
  })
  trace.readOwner = await callHandler(h.read, { params: { id: wsId }, session: s1 })
  trace.readNonMember = await callHandler(h.read, { params: { id: wsId }, session: s2 })
  trace.listOwner = await callHandler(h.list, { query: { limit: '10', offset: '0' }, session: s1 })
  trace.updateOwner = await callHandler(h.update, {
    params: { id: wsId },
    body: { name: 'Acme Updated' },
    session: s1,
  })
  trace.updateSlugTaken = await callHandler(h.update, {
    params: { id: wsId },
    body: { slug: 'acme-corp-2' },
    session: s1,
  })

  trace.invBob = await callHandler(h.invite, {
    params: { id: wsId },
    body: { email: 'bob@example.test', role: 'admin' },
    session: s1,
  })
  trace.invBobIdem = await callHandler(h.invite, {
    params: { id: wsId },
    body: { email: 'BOB@example.test', role: 'member' },
    session: s1,
  })
  trace.listInvOwner = await callHandler(h.listInvites, { params: { id: wsId }, session: s1 })
  trace.acceptBadToken = await callHandler(h.accept, { body: { token: 'nope' }, session: s2 })
  trace.acceptWrongEmail = await callHandler(h.accept, {
    body: { token: trace.invBob.data.token },
    session: s3,
  })
  trace.acceptBob = await callHandler(h.accept, {
    body: { token: trace.invBob.data.token },
    session: s2,
  })
  trace.acceptReuse = await callHandler(h.accept, {
    body: { token: trace.invBob.data.token },
    session: s2,
  })

  trace.adminEscalateInvite = await callHandler(h.invite, {
    params: { id: wsId },
    body: { email: 'carol@example.test', role: 'owner' },
    session: s2,
  })
  trace.invCarol = await callHandler(h.invite, {
    params: { id: wsId },
    body: { email: 'carol@example.test', role: 'member' },
    session: s2,
  })
  trace.acceptCarol = await callHandler(h.accept, {
    body: { token: trace.invCarol.data.token },
    session: s3,
  })
  trace.members = await callHandler(h.listAll, { params: { id: wsId }, session: s3 })
  trace.memberDeniedUpdate = await callHandler(h.update, {
    params: { id: wsId },
    body: { name: 'Hacked' },
    session: s3,
  })

  trace.adminDemoteOwner = await callHandler(h.updateRole, {
    params: { id: wsId, userId: U1 },
    body: { role: 'member' },
    session: s2,
  })
  trace.lastOwnerDemote = await callHandler(h.updateRole, {
    params: { id: wsId, userId: U1 },
    body: { role: 'admin' },
    session: s1,
  })
  trace.lastOwnerRemove = await callHandler(h.remove, {
    params: { id: wsId, userId: U1 },
    session: s1,
  })
  trace.promoteBobOwner = await callHandler(h.updateRole, {
    params: { id: wsId, userId: U2 },
    body: { role: 'owner' },
    session: s1,
  })
  trace.ownerLeaves = await callHandler(h.remove, { params: { id: wsId, userId: U1 }, session: s1 })
  trace.exOwnerRead = await callHandler(h.read, { params: { id: wsId }, session: s1 })

  trace.invToRevoke = await callHandler(h.invite, {
    params: { id: wsId },
    body: { email: 'temp@example.test', role: 'member' },
    session: s2,
  })
  trace.revoke = await callHandler(h.revoke, {
    params: { id: wsId, inviteId: trace.invToRevoke.data.id },
    session: s2,
  })
  trace.delDeniedMember = await callHandler(h.del, { params: { id: wsId }, session: s3 })
  trace.delOwner = await callHandler(h.del, { params: { id: wsId }, session: s2 })
  trace.readAfterDel = await callHandler(h.read, { params: { id: wsId }, session: s2 })

  await pool.end()
  return trace
}

async function runProject() {
  const pool = await setupDb([])
  await execSql('CREATE TABLE IF NOT EXISTS "users" ("id" UUID PRIMARY KEY, "email" TEXT NOT NULL)')
  await execSql(fs.readFileSync(path.join(PKG_BASE, 'project/src/__setup__/projects.sql'), 'utf8'))
  await db.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2), ($3, $4)', [
    U1,
    'owner@example.test',
    U2,
    'bob@example.test',
  ])
  const h = project.requestHandlerMap
  const s1 = { userId: U1 }
  const s2 = { userId: U2 }
  const trace = {}

  trace.unauth = await callHandler(h.create, { body: { name: 'App', projectType: 'api' } })
  trace.missingFields = await callHandler(h.create, { body: { name: 'App' }, session: s1 })
  trace.invalidType = await callHandler(h.create, {
    body: { name: 'App', projectType: 'invalid' },
    session: s1,
  })
  trace.c1 = await callHandler(h.create, {
    body: {
      name: 'My App',
      projectType: 'full-stack',
      framework: 'react',
      packages: ['@molecule/api-bond'],
    },
    session: s1,
  })
  const pId = trace.c1.data.id
  trace.c2 = await callHandler(h.create, {
    body: { name: 'My App', projectType: 'api' },
    session: s1,
  })
  trace.listU1 = await callHandler(h.list, { session: s1 })
  trace.listU2 = await callHandler(h.list, { session: s2 })
  trace.readOwner = await callHandler(h.read, { params: { id: pId }, session: s1 })
  trace.readOtherDirect = await callHandler(h.read, { params: { id: pId }, session: s2 })

  const { res: authRes1, out: authOut1 } = makeRes(s2)
  await h.authUser({ params: { id: pId } }, authRes1, () => {})
  trace.authUserForbidden = { status: authOut1.status, data: authOut1.data }

  trace.patch1 = await callHandler(h.update, {
    params: { id: pId },
    body: { settings: { model: 'gpt-6' }, envVars: { FOO: '1' }, templateSlug: 'blog' },
    session: s1,
  })
  trace.patch2 = await callHandler(h.update, {
    params: { id: pId },
    body: {
      settings: { effort: 'high' },
      envVars: { BAR: '2' },
      sandboxStatus: 'running',
      name: 'Renamed',
    },
    session: s1,
  })
  trace.del = await callHandler(h.del, { params: { id: pId }, session: s1 })
  trace.readAfterDel = await callHandler(h.read, { params: { id: pId }, session: s1 })

  await pool.end()
  return trace
}

async function runTemplate() {
  const pool = await setupDb(['template/src/__setup__/resource-templates.sql'])
  const h = template.requestHandlerMap
  const s1 = { userId: U1 }
  const s2 = { userId: U2 }
  const trace = {}

  trace.unauth = await callHandler(h.list, {})
  trace.invalid = await callHandler(h.create, {
    body: { resourceType: 'doc', slug: 'BAD!', name: '' },
    session: s1,
  })
  trace.createPriv = await callHandler(h.create, {
    body: {
      resourceType: 'doc',
      slug: 'priv-tpl',
      name: 'Private Doc',
      snapshot: { title: 'Hi {{name}}', items: ['{{greeting}}', 42] },
      variables: [
        { name: 'greeting', defaultValue: 'Welcome' },
        { name: 'org', required: true },
      ],
      tags: ['internal', 'draft'],
      isPublic: false,
    },
    session: s1,
  })
  const privId = trace.createPriv.data.id
  trace.conflict = await callHandler(h.create, {
    body: { resourceType: 'doc', slug: 'priv-tpl', name: 'Dup', snapshot: {} },
    session: s1,
  })
  trace.createPub = await callHandler(h.create, {
    body: {
      resourceType: 'doc',
      slug: 'pub-tpl',
      name: 'Public Doc',
      snapshot: { msg: '{{greeting}} {{name}} from {{org}}', count: 3, blank: '{{empty}}' },
      variables: [
        { name: 'greeting', defaultValue: 'Hello' },
        { name: 'org', required: true },
      ],
      tags: ['starter', 'featured'],
      isPublic: true,
    },
    session: s1,
  })
  const pubId = trace.createPub.data.id

  trace.readPrivOwner = await callHandler(h.read, { params: { id: privId }, session: s1 })
  trace.readPrivOther = await callHandler(h.read, { params: { id: privId }, session: s2 })
  trace.readPubOther = await callHandler(h.read, { params: { id: pubId }, session: s2 })
  trace.listU1 = await callHandler(h.list, { session: s1 })
  trace.listU2 = await callHandler(h.list, { session: s2 })
  trace.listU2CreatedByU1 = await callHandler(h.list, { query: { createdBy: U1 }, session: s2 })
  trace.listTags = await callHandler(h.list, { query: { tags: 'featured' }, session: s2 })

  trace.instPrivOther = await callHandler(h.instantiate, {
    params: { id: privId },
    body: { variables: { name: 'Bob' } },
    session: s2,
  })
  trace.instPubPartial = await callHandler(h.instantiate, {
    params: { id: pubId },
    body: { variables: { name: 'Ada', empty: null } },
    session: s2,
  })
  trace.instPubFull = await callHandler(h.instantiate, {
    params: { id: pubId },
    body: { variables: { name: 'Ada', greeting: 'Hey', org: 'Mol', empty: null } },
    session: s2,
  })

  trace.updateOther = await callHandler(h.update, {
    params: { id: pubId },
    body: { name: 'Steal' },
    session: s2,
  })
  trace.updateNoop = await callHandler(h.update, { params: { id: pubId }, body: {}, session: s1 })
  trace.updateBump = await callHandler(h.update, {
    params: { id: pubId },
    body: { name: 'Public Doc v2', tags: ['v2'] },
    session: s1,
  })
  trace.delOther = await callHandler(h.del, { params: { id: pubId }, session: s2 })
  trace.delOwner = await callHandler(h.del, { params: { id: pubId }, session: s1 })
  trace.delMissing = await callHandler(h.del, { params: { id: pubId }, session: s1 })

  await pool.end()
  return trace
}

async function runFeatureFlag() {
  const pool = await setupDb(['feature-flag/src/__setup__/feature_flags.sql'])
  const router = featureFlag.createFeatureFlagRouter()
  const call = (m, p, o) => dispatchRouter(router, m, p, o)
  const s1 = { userId: U1 }
  const s2 = { userId: U2 }
  const trace = {}

  trace.unauth = await call('GET', '/')
  trace.invalidCreate = await call('POST', '/', {
    body: { key: 'bad key!', name: '' },
    session: s1,
  })
  trace.create1 = await call('POST', '/', {
    body: {
      key: 'new-checkout',
      name: 'New Checkout',
      flag_type: 'boolean',
      rollout_percentage: 25,
      environment: 'staging',
    },
    session: s1,
  })
  const fId = trace.create1.data.id
  trace.create2 = await call('POST', '/', {
    body: { key: 'dark-mode', name: 'Dark Mode', flag_type: 'string', default_value: 'auto' },
    session: s1,
  })
  trace.listAll = await call('GET', '/', { session: s1 })
  trace.listEnv = await call('GET', '/', {
    query: { environment: 'staging', page: '1', limit: '10' },
    session: s1,
  })
  trace.getOwner = await call('GET', `/${fId}`, { session: s1 })
  trace.getOther = await call('GET', `/${fId}`, { session: s2 })
  trace.update = await call('PUT', `/${fId}`, {
    body: { is_enabled: true, state: 'on', rollout_percentage: 50 },
    session: s1,
  })
  trace.addRule1 = await call('POST', `/${fId}/rules`, {
    body: { attribute: 'plan', operator: 'eq', value: 'pro', serve_value: true, priority: 20 },
    session: s1,
  })
  trace.addRule2 = await call('POST', `/${fId}/rules`, {
    body: {
      attribute: 'email',
      operator: 'endsWith',
      value: '@mol.dev',
      serve_value: true,
      priority: 5,
    },
    session: s1,
  })
  trace.listRules = await call('GET', `/${fId}/rules`, { session: s1 })
  trace.listRulesOther = await call('GET', `/${fId}/rules`, { session: s2 })
  trace.delRule = await call('DELETE', `/${fId}/rules/${trace.addRule1.data.id}`, { session: s1 })
  trace.delRuleMissing = await call('DELETE', `/${fId}/rules/${MISSING_UUID}`, { session: s1 })
  trace.delFlag = await call('DELETE', `/${fId}`, { session: s1 })
  trace.delFlagMissing = await call('DELETE', `/${fId}`, { session: s1 })

  await pool.end()
  return trace
}

async function runStatusPage() {
  const pool = await setupDb([
    'status-page/src/__setup__/services.sql',
    'status-page/src/__setup__/checks.sql',
    'status-page/src/__setup__/incidents.sql',
    'status-page/src/__setup__/uptimeWindows.sql',
  ])
  const wrap = (handler) => async (req, res) => {
    const r = await handler(req, res)
    if (r) {
      if (r.headers) res.set(r.headers)
      res.status(r.statusCode).send(r.body)
    }
  }
  const h = statusPage.createRequestHandlerMap(wrap)
  const admin = { userId: U1, role: 'admin' }
  const normal = { userId: U2 }
  const trace = {}

  trace.initialStatus = await callHandler(h.getStatus, {})
  trace.anonCreateDenied = await callHandler(h.createService, {
    body: { name: 'API', url: 'https://api.example.com' },
  })
  trace.userCreateDenied = await callHandler(h.createService, {
    body: { name: 'API', url: 'https://api.example.com' },
    session: normal,
  })
  trace.badUrlFtp = await callHandler(h.createService, {
    body: { name: 'FTP', url: 'ftp://example.com' },
    session: admin,
  })
  trace.badUrlCreds = await callHandler(h.createService, {
    body: { name: 'Cred', url: 'https://u:p@example.com' },
    session: admin,
  })

  trace.svc1 = await callHandler(h.createService, {
    body: { name: 'API', url: 'https://api.example.com/health', groupName: 'Core' },
    session: admin,
  })
  const svc1Id = trace.svc1.data.props.id
  trace.svc2 = await callHandler(h.createService, {
    body: { name: 'Web', url: 'https://web.example.com' },
    session: admin,
  })
  const svc2Id = trace.svc2.data.props.id
  trace.updateSvc = await callHandler(h.updateService, {
    params: { id: svc1Id },
    body: { timeoutMs: 5000 },
    session: admin,
  })

  await db.create('checks', {
    serviceId: svc1Id,
    status: 'up',
    httpStatus: 200,
    latencyMs: 42,
    checkedAt: '2026-06-01T10:00:00.000Z',
  })
  await db.create('checks', {
    serviceId: svc2Id,
    status: 'degraded',
    httpStatus: 200,
    latencyMs: 850,
    checkedAt: '2026-06-01T10:00:00.000Z',
  })
  trace.statusDegraded = await callHandler(h.getStatus, {})
  await db.create('checks', {
    serviceId: svc2Id,
    status: 'down',
    httpStatus: 503,
    latencyMs: 1200,
    error: '503',
    checkedAt: '2026-06-01T10:05:00.000Z',
  })
  trace.statusDown = await callHandler(h.getStatus, {})
  trace.listServices = await callHandler(h.listServices, {})
  trace.getService = await callHandler(h.getService, { params: { id: svc2Id } })

  await db.create('uptimeWindows', {
    serviceId: svc1Id,
    window: '24h',
    uptimePct: 99.95,
    totalChecks: 100,
    upChecks: 99,
    avgLatencyMs: 45.5,
  })
  trace.uptimeFiltered = await callHandler(h.getUptime, { query: { serviceId: svc1Id } })

  trace.incMissingSvc = await callHandler(h.createIncident, {
    body: {
      serviceId: MISSING_UUID,
      title: 'Outage',
      severity: 'major',
      status: 'investigating',
      startedAt: '2026-06-01T10:05:00.000Z',
    },
    session: admin,
  })
  trace.incCreate = await callHandler(h.createIncident, {
    body: {
      serviceId: svc2Id,
      title: 'Web Down',
      description: '503s',
      severity: 'critical',
      status: 'investigating',
      startedAt: '2026-06-01T10:05:00.000Z',
    },
    session: admin,
  })
  const incId = trace.incCreate.data.props.id
  trace.incUpdate = await callHandler(h.updateIncident, {
    params: { id: incId },
    body: { status: 'resolved', resolvedAt: '2026-06-01T10:20:00.000Z' },
    session: admin,
  })
  trace.listIncResolved = await callHandler(h.listIncidents, { query: { status: 'resolved' } })
  trace.delSvc = await callHandler(h.deleteService, { params: { id: svc2Id }, session: admin })
  trace.getDeletedSvc = await callHandler(h.getService, { params: { id: svc2Id } })

  await pool.end()
  return trace
}

async function runSubscriber() {
  const pool = await setupDb(['subscriber/src/__setup__/subscribers.sql'])
  const h = subscriber.requestHandlerMap
  const admin = { userId: U1, isAdmin: true }
  const normal = { userId: U2 }
  const trace = {}

  trace.unauthSub = await callHandler(h.subscribe, {
    body: { channel: 'email', address: 'a@b.com' },
  })
  trace.forbiddenSub = await callHandler(h.subscribe, {
    body: { channel: 'email', address: 'a@b.com' },
    session: normal,
  })
  trace.badChannel = await callHandler(h.subscribe, {
    body: { channel: 'fax', address: '123' },
    session: admin,
  })
  trace.badEmail = await callHandler(h.subscribe, {
    body: { channel: 'email', address: 'not-email' },
    session: admin,
  })
  trace.subEmail = await callHandler(h.subscribe, {
    body: {
      channel: 'email',
      address: 'alice@example.test',
      topic: 'incidents',
      metadata: { locale: 'en' },
    },
    session: admin,
  })
  trace.dupEmail = await callHandler(h.subscribe, {
    body: { channel: 'email', address: 'alice@example.test', topic: 'incidents' },
    session: admin,
  })
  trace.subSms = await callHandler(h.subscribe, {
    body: { channel: 'sms', address: '+14155550199', topic: 'alerts' },
    session: admin,
  })
  trace.subWebhook = await callHandler(h.subscribe, {
    body: { channel: 'webhook', address: 'https://hooks.example.test/status' },
    session: admin,
  })

  const ct = trace.subEmail.data.confirmToken
  const ut = trace.subEmail.data.unsubscribeToken
  const subId = trace.subEmail.data.subscriber.id

  trace.confirmBad = await callHandler(h.confirm, { params: { token: 'bogus' } })
  trace.confirm1 = await callHandler(h.confirm, { params: { token: ct } })
  trace.confirm2 = await callHandler(h.confirm, { params: { token: ct } })
  trace.unsub1 = await callHandler(h.unsubscribe, { params: { token: ut } })
  trace.unsub2 = await callHandler(h.unsubscribe, { params: { token: ut } })
  trace.confirmAfterUnsub = await callHandler(h.confirm, { params: { token: ct } })

  trace.listForbidden = await callHandler(h.list, { session: normal })
  trace.listBadFilter = await callHandler(h.list, { query: { channel: 'carrier' }, session: admin })
  trace.listAll = await callHandler(h.list, { query: { page: '1', limit: '10' }, session: admin })
  trace.listFiltered = await callHandler(h.list, {
    query: { channel: 'sms', topic: 'alerts' },
    session: admin,
  })
  trace.readSub = await callHandler(h.read, { params: { id: subId }, session: admin })
  trace.delSub = await callHandler(h.del, { params: { id: subId }, session: admin })
  trace.delMissing = await callHandler(h.del, { params: { id: subId }, session: admin })

  await pool.end()
  return trace
}

async function runForumThread() {
  const pool = await setupDb(['forum-thread/src/__setup__/forum_threads.sql'])
  const router = forumThread.createForumThreadRouter({ isModeratorFor: (uid) => uid === U3 })
  const call = (m, p, o) => dispatchRouter(router, m, p, o)
  const s1 = { userId: U1 }
  const s2 = { userId: U2 }
  const mod = { userId: U3 }
  const trace = {}

  trace.unauthCreate = await call('POST', '/', { body: { title: 'Hi', body: 'Body' } })
  trace.create1 = await call('POST', '/', {
    body: { title: 'Hello Forum!', body: 'First post' },
    session: s1,
  })
  const t1 = trace.create1.data.id
  trace.create2 = await call('POST', '/', {
    body: { title: 'Second Topic', body: 'More discussion' },
    session: s2,
  })
  const t2 = trace.create2.data.id

  trace.get1 = await call('GET', `/${t1}`)
  trace.get2 = await call('GET', `/${t1}`)
  trace.reply1 = await call('POST', `/${t1}/replies`, {
    body: { body: 'Great thread' },
    session: s2,
  })
  const r1 = trace.reply1.data.id
  trace.replyNested = await call('POST', `/${t1}/replies`, {
    body: { body: 'Nested reply', parent_reply_id: r1 },
    session: s1,
  })
  trace.replyBadParent = await call('POST', `/${t2}/replies`, {
    body: { body: 'Cross thread', parent_reply_id: r1 },
    session: s1,
  })
  trace.listReplies = await call('GET', `/${t1}/replies`)

  trace.voteUp = await call('POST', `/${t1}/vote`, { body: { value: 1 }, session: s2 })
  trace.voteSame = await call('POST', `/${t1}/vote`, { body: { value: 1 }, session: s2 })
  trace.voteFlip = await call('POST', `/${t1}/vote`, { body: { value: -1 }, session: s2 })
  trace.voteBad = await call('POST', `/${t1}/vote`, { body: { value: 0 }, session: s2 })
  trace.voteReply = await call('POST', `/replies/${r1}/vote`, { body: { value: 1 }, session: s1 })

  trace.authorCannotPin = await call('PUT', `/${t1}`, { body: { is_pinned: true }, session: s1 })
  trace.otherCannotEdit = await call('PUT', `/${t1}`, { body: { title: 'Stolen' }, session: s2 })
  trace.authorEdit = await call('PUT', `/${t1}`, {
    body: { title: 'Hello Forum (Edited)' },
    session: s1,
  })
  trace.modPinAndLock = await call('PUT', `/${t1}`, {
    body: { is_pinned: true, status: 'locked' },
    session: mod,
  })
  trace.replyLocked = await call('POST', `/${t1}/replies`, {
    body: { body: 'Too late' },
    session: s2,
  })
  trace.listPinned = await call('GET', '/', { query: { sort: 'pinned' } })
  trace.listTop = await call('GET', '/', { query: { sort: 'top' } })

  trace.delReply = await call('DELETE', `/replies/${r1}`, { session: s2 })
  trace.repliesAfterDel = await call('GET', `/${t1}/replies`)
  trace.delThread = await call('DELETE', `/${t1}`, { session: mod })
  trace.getAfterDel = await call('GET', `/${t1}`)

  await pool.end()
  return trace
}

const out = {
  workspace: await runWorkspace(),
  project: await runProject(),
  template: await runTemplate(),
  featureFlag: await runFeatureFlag(),
  statusPage: await runStatusPage(),
  subscriber: await runSubscriber(),
  forumThread: await runForumThread(),
}
console.log(JSON.stringify(out))
