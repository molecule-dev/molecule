import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as auditDb from '@molecule/api-audit-database'
import * as auditFile from '@molecule/api-audit-file'
import { bond } from '@molecule/api-bond'
import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as flagsDb from '@molecule/api-feature-flags-database'
import * as leadershipPg from '@molecule/api-instance-leadership-postgresql'
import * as tenancySchema from '@molecule/api-multi-tenancy-schema'
import * as reportingDb from '@molecule/api-reporting-database'
import * as workflowDb from '@molecule/api-workflow-database'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const out = {}

// 1. @molecule/api-instance-leadership-postgresql
{
  const queries = []
  const listeners = new Map()
  let lockedReply = true
  const fakeClient = {
    on(event, fn) {
      listeners.set(event, fn)
    },
    async query(config) {
      const text = typeof config === 'string' ? config : config.text
      const values = typeof config === 'string' ? undefined : config.values
      queries.push({ text, values: values ?? null })
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: lockedReply }] }
      return { rows: [] }
    },
    async end() {
      queries.push({ text: 'END', values: null })
    },
  }
  const session = new leadershipPg.PgLeaderLockSession(fakeClient, 4242)
  const lostEvents = []
  session.onLost(() => lostEvents.push('lost'))
  const firstLock = await session.tryLock()
  lockedReply = false
  const secondLock = await session.tryLock()
  await session.release()

  const lostSession = new leadershipPg.PgLeaderLockSession(fakeClient, 4242)
  const lostEvents2 = []
  lostSession.onLost(() => lostEvents2.push('lost2'))
  listeners.get('end')()
  const afterLostLock = await lostSession.tryLock()

  const prevUrl = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  let missingUrlError = null
  try {
    const factory = leadershipPg.createPostgresLockFactory({ lockId: 99 })
    await factory()
  } catch (err) {
    missingUrlError = err.message
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl
  }

  let acquireAllowed = false
  let sessionLostCb = null
  const events = []
  const states = []
  const provider = leadershipPg.createProvider({
    lockId: 123,
    retryMs: 50,
    createSession: async () => ({
      async tryLock() {
        return acquireAllowed
      },
      async release() {
        events.push('session_released')
      },
      onLost(cb) {
        sessionLostCb = cb
      },
    }),
  })
  states.push(provider.state())
  acquireAllowed = true
  provider.acquire({
    onAcquired: () => events.push('acquired'),
    onLost: () => events.push('lost'),
  })
  await new Promise((r) => setTimeout(r, 30))
  states.push(provider.state(), provider.isLeader())
  acquireAllowed = false
  sessionLostCb()
  await new Promise((r) => setTimeout(r, 20))
  states.push(provider.state())
  await provider.release()
  states.push(provider.state(), provider.isLeader())

  out.instanceLeadershipPostgresql = {
    queries,
    firstLock,
    secondLock,
    lostEvents,
    lostEvents2,
    afterLostLock,
    missingUrlError,
    states,
    events,
  }
}

// 2. @molecule/api-multi-tenancy-schema
{
  const p = tenancySchema.createProvider()
  const outsideGet = p.getTenant()
  let outsideSetError = null
  try {
    p.setTenant('x')
  } catch (err) {
    outsideSetError = err.message
  }
  const t1 = await p.createTenant({ name: 'Acme', metadata: { plan: 'pro' } })
  const t2 = await p.createTenant({ name: 'Suspended' })
  t2.status = 'suspended'
  const scoped = tenancySchema.runWithTenant(t1.id, () => {
    const before = p.getTenant()
    p.setTenant('switched')
    const after = p.getTenant()
    return [before, after]
  })
  const afterScope = p.getTenant()

  const runMw = async (provider, headers) => {
    let status = null
    let body = null
    let nextCalled = false
    let nextError = null
    let activeTenant = null
    const mw = provider.getTenantMiddleware()
    const res = {
      status(code) {
        status = code
        return {
          json(payload) {
            body = payload
          },
        }
      },
    }
    await mw({ headers }, res, (err) => {
      if (err) {
        nextError = err.message
      } else {
        nextCalled = true
        activeTenant = provider.getTenant()
      }
    })
    return { status, body, nextCalled, nextError, activeTenant }
  }

  const mwNoHeader = await runMw(p, {})
  const mwUnconfigured = await runMw(p, { 'x-tenant-id': t1.id })

  const pDefault = tenancySchema.createProvider({ defaultTenantId: 'public' })
  const mwDefault = await runMw(pDefault, {})

  const allowedIds = []
  const pSec = tenancySchema.createProvider({
    tenantHeader: 'X-Org-Id',
    resolveAuthorizedTenantIds: (req) => {
      if (req.headers['x-boom']) throw new Error('auth down')
      return allowedIds
    },
  })
  const s1 = await pSec.createTenant({ name: 'Alpha' })
  const s2 = await pSec.createTenant({ name: 'Beta' })
  s2.status = 'suspended'
  allowedIds.push(s1.id, s2.id, 'missing-id')
  const mwForbidden = await runMw(pSec, { 'x-org-id': 'other-tenant' })
  const mwResolverErr = await runMw(pSec, { 'x-org-id': s1.id, 'x-boom': '1' })
  const mwNotFound = await runMw(pSec, { 'x-org-id': 'missing-id' })
  const mwSuspended = await runMw(pSec, { 'x-org-id': s2.id })
  const mwAllowed = await runMw(pSec, { 'x-org-id': s1.id })

  const pRaw = tenancySchema.createProvider({ allowUnauthorizedTenantHeader: true })
  const r1 = await pRaw.createTenant({ name: 'Raw' })
  const mwRaw = await runMw(pRaw, { 'x-tenant-id': r1.id })

  const clearedOnDelete = await tenancySchema.runWithTenant(s1.id, async () => {
    await pSec.deleteTenant(s1.id)
    return pSec.getTenant()
  })
  let deleteMissingErr = null
  try {
    await pSec.deleteTenant('nope')
  } catch (err) {
    deleteMissingErr = err.message
  }

  out.multiTenancySchema = {
    outsideGet,
    outsideSetError,
    scoped: [scoped[0] === t1.id, scoped[1]],
    afterScope,
    listCount: (await p.listTenants()).length,
    mwNoHeader,
    mwUnconfigured,
    mwDefault,
    mwForbidden,
    mwResolverErr,
    mwNotFound,
    mwSuspended: {
      ...mwSuspended,
      body: { error: mwSuspended.body.error.replace(s2.id, '<S2>') },
    },
    mwAllowed: {
      ...mwAllowed,
      activeMatches: mwAllowed.activeTenant === s1.id,
      activeTenant: '<S1>',
    },
    mwRaw: {
      ...mwRaw,
      activeMatches: mwRaw.activeTenant === r1.id,
      activeTenant: '<R1>',
    },
    clearedOnDelete,
    deleteMissingErr,
  }
}

// 3. @molecule/api-audit-database
{
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  const ddl =
    'CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, ' +
    'resource TEXT NOT NULL, resource_id TEXT, details TEXT, ip TEXT, user_agent TEXT, timestamp TEXT NOT NULL)'
  await db.query(ddl)
  const seed = [
    {
      id: 'a1',
      actor: 'alice',
      action: 'create',
      resource: 'post',
      resource_id: 'p1',
      details: JSON.stringify({ note: 'hello, "world"' }),
      ip: '10.0.0.1',
      user_agent: 'Agent/1',
      timestamp: '2026-01-01T10:00:00.000Z',
    },
    {
      id: 'a2',
      actor: 'bob',
      action: 'delete',
      resource: 'post',
      resource_id: 'p2',
      details: null,
      ip: null,
      user_agent: null,
      timestamp: '2026-01-02T10:00:00.000Z',
    },
    {
      id: 'a3',
      actor: 'alice',
      action: 'update',
      resource: 'comment',
      resource_id: 'c1',
      details: JSON.stringify({ line: 'a\nb' }),
      ip: '10.0.0.2',
      user_agent: 'Agent/2',
      timestamp: '2026-01-03T10:00:00.000Z',
    },
  ]
  for (const row of seed) await db.create('audit_log', row)

  const p = auditDb.createProvider()
  const page1 = await p.query({ page: 1, perPage: 2 })
  const filtered = await p.query({
    actor: 'alice',
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: new Date('2026-01-02T00:00:00.000Z'),
  })
  const jsonExport = (await p.export({}, 'json')).toString('utf8')
  const csvExport = (await p.export({}, 'csv')).toString('utf8')
  const emptyJson = (await p.export({ actor: 'nobody' }, 'json')).toString('utf8')
  await p.log({
    actor: 'carol',
    action: 'login',
    resource: 'session',
    resourceId: 's9',
    details: { ok: true },
    ip: '127.0.0.1',
    userAgent: 'UA',
  })
  const logged = await p.query({ actor: 'carol' })
  await pool.end()

  out.auditDatabase = {
    ddl,
    seed,
    page1,
    filtered,
    jsonExport,
    csvExport,
    emptyJson,
    loggedTotal: logged.total,
    loggedFirst: {
      actor: logged.data[0].actor,
      action: logged.data[0].action,
      resource: logged.data[0].resource,
      resourceId: logged.data[0].resourceId,
      details: logged.data[0].details,
      ip: logged.data[0].ip,
      userAgent: logged.data[0].userAgent,
      uuid: /^[a-f0-9-]{36}$/.test(logged.data[0].id),
    },
  }
}

// 4. @molecule/api-audit-file
{
  const validationErrors = []
  for (const cfg of [{ filePrefix: '../bad' }, { maxFileSize: 0 }]) {
    try {
      auditFile.createProvider(cfg)
    } catch (err) {
      validationErrors.push(err.message)
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'audit-ref-'))
  try {
    const seedLines = [
      JSON.stringify({
        id: 'f1',
        actor: 'alice',
        action: 'create',
        resource: 'doc',
        resourceId: 'd1',
        details: { msg: 'a,b "c"' },
        ip: '1.2.3.4',
        userAgent: 'Bot',
        timestamp: '2026-02-01T00:00:00.000Z',
      }),
      'not valid json',
      JSON.stringify({
        id: 'f2',
        actor: 'bob',
        action: 'delete',
        resource: 'doc',
        timestamp: '2026-02-02T00:00:00.000Z',
      }),
    ].join('\n')
    writeFileSync(join(dir, 'audit-2026-02-01.ndjson'), `${seedLines}\n`)
    const p = auditFile.createProvider({ directory: dir })
    const queried = await p.query({ page: 1, perPage: 1 })
    const csvExport = (await p.export({}, 'csv')).toString('utf8')
    const jsonExport = (await p.export({ actor: 'alice' }, 'json')).toString('utf8')

    const rotDir = join(dir, 'rot')
    mkdirSync(rotDir)
    const rot = auditFile.createProvider({ directory: rotDir, maxFileSize: 120, filePrefix: 'sec' })
    await rot.log({
      actor: 'a',
      action: 'x',
      resource: 'r',
      details: { pad: '0123456789'.repeat(8) },
    })
    await rot.log({
      actor: 'b',
      action: 'y',
      resource: 'r',
      details: { pad: '0123456789'.repeat(8) },
    })
    const rotFiles = readdirSync(rotDir).filter((f) => f.startsWith('sec') && f.endsWith('.ndjson'))
    const rotCount = (await rot.query({})).total

    const missing = auditFile.createProvider({ directory: join(dir, 'nope') })
    const missingEmpty = await missing.query({})

    out.auditFile = {
      validationErrors,
      seedLines,
      queried,
      csvExport,
      jsonExport,
      rotatedCount: rotFiles.length >= 2,
      rotCount,
      missingEmpty,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 5. @molecule/api-feature-flags-database
{
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  const ddl =
    'CREATE TABLE feature_flags (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, enabled BOOLEAN NOT NULL, ' +
    'description TEXT, rules TEXT, percentage INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
  await db.query(ddl)

  const p = flagsDb.createProvider()
  const unknown = await p.isEnabled('missing')
  const unknownGet = await p.getFlag('missing')
  await p.setFlag({ name: 'off', enabled: false, description: 'Disabled' })
  await p.setFlag({
    name: 'beta',
    enabled: true,
    description: 'Beta rules',
    rules: [
      { attribute: 'plan', operator: 'in', value: ['pro', 'enterprise'] },
      { attribute: 'tier', operator: 'notIn', value: ['blocked'] },
      { attribute: 'age', operator: 'gt', value: 10 },
      { attribute: 'risk', operator: 'lt', value: 5 },
      { attribute: 'role', operator: 'eq', value: 'admin' },
      { attribute: 'region', operator: 'neq', value: 'antarctica' },
    ],
  })
  await p.setFlag({ name: 'rollout', enabled: true, percentage: 37 })
  await p.setFlag({
    name: 'badop',
    enabled: true,
    rules: [{ attribute: 'x', operator: 'regex', value: '.*' }],
  })
  await p.setFlag({ name: 'off', enabled: false, description: 'Still disabled' })

  const rulePass = await p.isEnabled('beta', {
    attributes: { plan: 'pro', tier: 'ok', age: 20, risk: 2, role: 'admin', region: 'us' },
  })
  const ruleFail = await p.isEnabled('beta', {
    attributes: { plan: 'free', tier: 'ok', age: 20, risk: 2, role: 'admin', region: 'us' },
  })
  const ruleNoCtx = await p.isEnabled('beta')
  const badOpEval = await p.isEnabled('badop', { attributes: { x: '1' } })

  const users = Array.from({ length: 20 }, (_, i) => `user-${i}`)
  const rolloutResults = {}
  for (const u of users) rolloutResults[u] = await p.isEnabled('rollout', { userId: u })

  const allNames = (await p.getAllFlags()).map((f) => [
    f.name,
    f.enabled,
    f.description ?? null,
    f.percentage ?? null,
  ])
  const evalAll = await p.evaluateForUser('user-3')
  const evalSubset = await p.evaluateForUser('user-3', ['off', 'rollout'])
  await p.deleteFlag('badop')
  let deleteErr = null
  try {
    await p.deleteFlag('badop')
  } catch (err) {
    deleteErr = err.message
  }
  await pool.end()

  out.featureFlagsDatabase = {
    ddl,
    unknown,
    unknownGet,
    rulePass,
    ruleFail,
    ruleNoCtx,
    badOpEval,
    users,
    rolloutResults,
    allNames,
    evalAll,
    evalSubset,
    deleteErr,
  }
}

// 6. @molecule/api-reporting-database
{
  const aggQuery = {
    table: 'sales-2026',
    dimensions: ['region', 'channel'],
    measures: [
      { field: '*', function: 'count', alias: 'orders' },
      { field: 'amount', function: 'sum', alias: 'revenue' },
      { field: 'amount', function: 'avg' },
      { field: 'amount', function: 'min', alias: 'min_amt' },
      { field: 'amount', function: 'max', alias: 'max_amt' },
      { field: 'customer_id', function: 'countDistinct', alias: 'customers' },
    ],
    filters: [
      { field: 'status', operator: 'eq', value: 'paid' },
      { field: 'kind', operator: 'neq', value: 'refund' },
      { field: 'amount', operator: 'gt', value: 0 },
      { field: 'qty', operator: 'gte', value: 1 },
      { field: 'discount', operator: 'lt', value: 50 },
      { field: 'tax', operator: 'lte', value: 20 },
      { field: 'country', operator: 'in', value: ['US', 'CA'] },
      { field: 'tag', operator: 'notIn', value: ['test'] },
      { field: 'created', operator: 'between', value: ['2026-01-01', '2026-12-31'] },
      { field: 'sku', operator: 'like', value: 'PRO%' },
    ],
    having: [{ field: 'revenue', operator: 'gte', value: 100 }],
    orderBy: [{ field: 'revenue', direction: 'desc' }],
    limit: 25,
  }
  const flatQuery = {
    table: 'orders',
    measures: [{ field: '*', function: 'count' }],
    filters: [{ field: 'ok', operator: 'eq', value: true }],
  }
  const tsQuery = {
    table: 'events',
    dateField: 'created_at',
    interval: 'day',
    measures: [{ field: 'id', function: 'count', alias: 'hits' }],
    filters: [{ field: 'kind', operator: 'eq', value: 'click' }],
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  }

  const cronCases = [
    ['0 9 * * 1-5', '2026-01-05T09:00:00.000Z'],
    ['0 9 * * 7', '2026-01-04T09:00:00.000Z'],
    ['*/15 * 10 * 1', '2026-01-05T00:30:00.000Z'],
    ['5/20 * * * *', '2026-01-05T00:45:00.000Z'],
    ['0,30 12 * * *', '2026-01-05T12:15:00.000Z'],
  ].map(([expr, iso]) => ({ expr, iso, match: reportingDb.cronMatches(expr, new Date(iso)) }))

  const cronErrors = []
  for (const bad of ['* * *', '*/0 * * * *', 'abc * * * *']) {
    try {
      reportingDb.cronMatches(bad, new Date('2026-01-05T09:00:00.000Z'))
    } catch (err) {
      cronErrors.push(err.message)
    }
  }

  const dueNow = new Date('2026-01-05T09:00:30.000Z')
  const dueCases = [
    reportingDb.isScheduleDue({ schedule: '0 9 * * *', lastRunAt: null }, dueNow),
    reportingDb.isScheduleDue(
      { schedule: '0 9 * * *', lastRunAt: '2026-01-05T09:00:05.000Z' },
      dueNow,
    ),
    reportingDb.isScheduleDue(
      { schedule: '0 9 * * *', lastRunAt: '2026-01-05T08:59:59.000Z' },
      dueNow,
    ),
  ]

  const sqlLog = []
  const schedules = []
  const aggRows = [
    { region: '=SUM(A1)', amount: -42.5, note: 'a, "b" <c>' },
    { region: '+cmd', amount: 100, note: null },
  ]
  const tsRows = [
    { date: new Date('2026-01-01T00:00:00.000Z'), hits: '12' },
    { date: '2026-01-02T00:00:00.000Z', hits: 7 },
  ]
  db.setPool({
    async query(sql, params) {
      if (sqlLog.length < 5) sqlLog.push({ sql, params: params ?? null })
      if (sql.includes('SELECT COUNT(*) AS "total"')) return { rows: [{ total: '2' }], rowCount: 1 }
      if (sql.includes('date_trunc')) return { rows: tsRows, rowCount: tsRows.length }
      if (sql.includes('INSERT INTO "_rep_schedules"')) {
        schedules.push({
          id: params[0],
          name: params[1],
          query: params[2],
          format: params[3],
          schedule: params[4],
          recipients: params[5],
          created_at: '2026-01-01T00:00:00.000Z',
          last_run_at: null,
        })
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('SELECT "id", "name"'))
        return { rows: schedules.map((s) => ({ ...s })), rowCount: schedules.length }
      if (sql.includes('UPDATE "_rep_schedules"')) {
        const s = schedules.find((x) => x.id === params[1])
        if (s) s.last_run_at = params[0]
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('DELETE FROM "_rep_schedules"')) {
        const i = schedules.findIndex((x) => x.id === params[0])
        if (i >= 0) schedules.splice(i, 1)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM "empty_tbl"')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "sales_2026"')) return { rows: aggRows, rowCount: aggRows.length }
      return { rows: [], rowCount: 0 }
    },
  })

  const rp = reportingDb.createProvider({ tablePrefix: '_rep_', maxRows: 500 })
  const aggRes = await rp.aggregate(aggQuery)
  await rp.aggregate(flatQuery)
  const tsRes = await rp.timeSeries(tsQuery)

  let badIntervalErr = null
  try {
    await rp.timeSeries({ ...tsQuery, interval: "day'; DROP TABLE users;--" })
  } catch (err) {
    badIntervalErr = err.message
  }
  let badOpErr = null
  try {
    await rp.aggregate({
      table: 'orders',
      measures: [{ field: '*', function: 'count' }],
      filters: [{ field: 'a', operator: 'bogus', value: 1 }],
    })
  } catch (err) {
    badOpErr = err.message
  }

  const csvOut = (await rp.export(aggQuery, 'csv')).toString('utf8')
  const jsonOut = (await rp.export(aggQuery, 'json')).toString('utf8')
  const xlsxOut = (await rp.export(aggQuery, 'xlsx')).toString('utf8')
  const emptyXlsx = (
    await rp.export({ table: 'empty_tbl', measures: [{ field: '*', function: 'count' }] }, 'xlsx')
  ).toString('utf8')
  const tsCsv = (await rp.export(tsQuery, 'csv')).toString('utf8')

  await rp.schedule({
    name: 'Daily',
    query: aggQuery,
    format: 'csv',
    schedule: '0 9 * * *',
    recipients: ['a@b.c'],
  })
  const sSkip = await rp.schedule({
    name: 'Weekly',
    query: aggQuery,
    format: 'json',
    schedule: '0 10 * * *',
  })
  await rp.schedule({
    name: 'Broken',
    query: aggQuery,
    format: 'csv',
    schedule: '0 9 * * *',
    recipients: ['fail@b.c'],
  })
  const listed = (await rp.listSchedules()).map((s) => ({
    name: s.name,
    format: s.format,
    recipients: s.recipients,
    lastRunAt: s.lastRunAt,
  }))
  const delivered = []
  const run1 = await rp.runDueReports(
    async (d) => {
      if (d.schedule.name === 'Broken') throw new Error('smtp down')
      delivered.push({ name: d.schedule.name, format: d.format, bytes: d.data.length })
    },
    { now: dueNow },
  )
  const run2 = await rp.runDueReports(async () => {}, { now: dueNow })
  await rp.cancelSchedule(sSkip)
  const afterCancel = (await rp.listSchedules()).map((s) => s.name)

  out.reportingDatabase = {
    aggQuery,
    flatQuery,
    tsQuery,
    sqlLog,
    badIntervalErr,
    badOpErr,
    cronCases,
    cronErrors,
    dueCases,
    aggRows,
    aggRes,
    tsRes,
    csvOut,
    jsonOut,
    xlsxOut,
    emptyXlsx,
    tsCsv,
    listed,
    delivered,
    run1: {
      deliveredCount: run1.delivered.length,
      skippedCount: run1.skipped.length,
      failedErrors: run1.failed.map((f) => f.error),
    },
    run2: {
      deliveredCount: run2.delivered.length,
      skippedCount: run2.skipped.length,
      failedCount: run2.failed.length,
    },
    afterCancel,
  }
}

// 7. @molecule/api-workflow-database
{
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  const ddl = [
    "CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, initialState TEXT NOT NULL, states TEXT NOT NULL, createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    "CREATE TABLE workflow_instances (id TEXT PRIMARY KEY, workflowId TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    "CREATE TABLE workflow_events (id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, action TEXT NOT NULL, fromState TEXT NOT NULL, toState TEXT NOT NULL, data TEXT, createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  ]
  for (const sql of ddl) await db.query(sql)

  workflowDb.clearWorkflowHandlers()
  const order = []
  const wf = await workflowDb.provider.createWorkflow({
    name: 'order-flow',
    initialState: 'draft',
    states: {
      draft: {
        onExit: 'exitDraft',
        transitions: {
          submit: { target: 'review', guard: 'hasItems', action: 'stampSubmit' },
        },
      },
      review: {
        onEnter: 'enterReview',
        transitions: {
          approve: { target: 'approved' },
        },
      },
      approved: { transitions: {} },
    },
  })

  const inst = await workflowDb.provider.startInstance(wf.id, { items: 0 })
  const availDraft = await workflowDb.provider.getAvailableActions(inst.id)

  const errors = []
  const captureErr = async (fn) => {
    try {
      await fn()
    } catch (err) {
      errors.push({ name: err.name, message: err.message, guard: err.guard ?? null })
    }
  }

  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit'))
  workflowDb.registerGuard('hasItems', (ctx) => Number(ctx.data.items) > 0)
  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit'))
  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit', { items: 2 }))
  workflowDb.registerHook('exitDraft', (ctx) => {
    order.push('onExit')
    ctx.data.exited = true
  })
  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit', { items: 2 }))
  workflowDb.registerAction('stampSubmit', (ctx) => {
    order.push('action')
    ctx.data.stamped = true
  })
  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit', { items: 2 }))
  workflowDb.registerHook('enterReview', (ctx) => {
    order.push('onEnter')
    ctx.data.entered = true
  })

  const afterSubmit = await workflowDb.provider.transition(inst.id, 'submit', { items: 2 })
  const stateReview = await workflowDb.provider.getState(inst.id)
  const availReview = await workflowDb.provider.getAvailableActions(inst.id)
  await captureErr(() => workflowDb.provider.transition(inst.id, 'submit'))
  const afterApprove = await workflowDb.provider.transition(inst.id, 'approve')
  const history = (await workflowDb.provider.getHistory(inst.id)).map((e) => ({
    action: e.action,
    fromState: e.fromState,
    toState: e.toState,
    data: e.data ?? null,
  }))
  await captureErr(() => workflowDb.provider.getState('missing-inst'))
  await captureErr(() => workflowDb.provider.startInstance('missing-wf'))

  workflowDb.clearWorkflowHandlers()
  await pool.end()

  out.workflowDatabase = {
    ddl,
    availDraft,
    errors: errors.map((e) => ({ ...e, message: e.message.replace(inst.id, '<INST>') })),
    order,
    afterSubmit: { state: afterSubmit.state, data: afterSubmit.data },
    stateReview,
    availReview,
    afterApprove: { state: afterApprove.state, data: afterApprove.data },
    history,
  }
}

console.log(JSON.stringify(out))
