import { text as readStdin } from 'node:stream/consumers'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')
const { mode } = input

async function runComplianceGdpr() {
  const { createProvider } = await import('@molecule/api-compliance-gdpr')
  const NativeDate = Date
  let nowMs = Date.parse('2026-03-04T10:00:00.000Z')
  globalThis.Date = class extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]))
    }
    static now() {
      return nowMs
    }
  }

  try {
    const erased = []
    const providerA = createProvider({
      categories: ['profile', 'activity', 'billing'],
      legalObligationCategories: ['billing'],
      defaultLegalBasis: 'legitimate_interest',
      dataCollectors: [
        { category: 'profile', collect: async (uid) => ({ id: uid, name: 'Alice' }) },
        { category: 'billing', collect: async (uid) => ({ invoices: [uid + '-inv1'] }) },
      ],
    })

    const initialConsent = await providerA.getConsent('u1')
    nowMs += 1000
    await providerA.setConsent('u1', { purpose: 'marketing', granted: true, legalBasis: 'consent' })
    nowMs += 1000
    await providerA.setConsent('u1', {
      purpose: 'invoicing',
      granted: true,
      legalBasis: 'legal_obligation',
    })
    nowMs += 1000
    await providerA.setConsent('u1', {
      purpose: 'marketing',
      granted: false,
      legalBasis: 'consent',
    })
    const consentAfterSet = await providerA.getConsent('u1')

    nowMs += 1000
    const exported = await providerA.exportUserData('u1', 'json')

    nowMs += 1000
    const delFailed = await providerA.deleteUserData('u1')
    const consentAfterFailedDel = await providerA.getConsent('u1')

    // Partial & completed & retainLegalObligations: false & empty & throwing
    const providerB = createProvider({
      categories: ['profile', 'activity', 'billing'],
      legalObligationCategories: ['billing'],
      dataCollectors: [
        {
          category: 'profile',
          collect: async (uid) => ({ id: uid }),
          delete: async (uid) => {
            erased.push('profile:' + uid)
          },
        },
        {
          category: 'billing',
          collect: async (uid) => ({ id: uid }),
          delete: async (uid) => {
            erased.push('billing:' + uid)
          },
        },
      ],
    })

    nowMs += 1000
    const delPartial = await providerB.deleteUserData('u2')
    const delCompleted = await providerB.deleteUserData('u2', {
      categories: ['profile', 'billing'],
    })
    const delNoLegalRetain = await providerB.deleteUserData('u2', {
      categories: ['profile', 'billing'],
      retainLegalObligations: false,
    })
    const delOnlyLegal = await providerB.deleteUserData('u2', { categories: ['billing'] })
    const delEmpty = await providerB.deleteUserData('u2', { categories: [] })

    const providerC = createProvider({
      categories: ['profile'],
      dataCollectors: [
        {
          category: 'profile',
          collect: async () => ({}),
          delete: async () => {
            throw new Error('erase-boom')
          },
        },
      ],
    })
    let deleteThrowError = null
    try {
      await providerC.deleteUserData('u3')
    } catch (err) {
      deleteThrowError = err.message
    }

    const logA = (await providerA.getDataProcessingLog('u1')).map(({ id: _id, ...rest }) => rest)
    const logB = (await providerB.getDataProcessingLog('u2')).map(({ id: _id, ...rest }) => rest)

    console.log(
      JSON.stringify({
        initialConsent,
        consentAfterSet,
        exported,
        delFailed,
        delFailedHasCompletedAt: 'completedAt' in delFailed && delFailed.completedAt !== undefined,
        consentAfterFailedDel,
        delPartial,
        delCompleted,
        delNoLegalRetain,
        delOnlyLegal,
        delEmpty,
        erased,
        deleteThrowError,
        logA,
        logB,
      }),
    )
  } finally {
    globalThis.Date = NativeDate
  }
}

async function runReportingDatabase() {
  const { setPool } = await import('@molecule/api-database')
  const { createProvider, parseCronField, cronMatches, isScheduleDue } =
    await import('@molecule/api-reporting-database')

  const aggQuery = {
    table: 'orders',
    dimensions: ['region', 'tier'],
    measures: [
      { field: '*', function: 'count', alias: 'order_count' },
      { field: 'amount', function: 'sum', alias: 'revenue' },
      { field: 'amount', function: 'avg' },
      { field: 'user_id', function: 'countDistinct', alias: 'unique_users' },
      { field: 'amount', function: 'min', alias: 'min_amt' },
      { field: 'amount', function: 'max', alias: 'max_amt' },
    ],
    filters: [
      { field: 'status', operator: 'eq', value: 'paid' },
      { field: 'kind', operator: 'neq', value: 'refund' },
      { field: 'amount', operator: 'gt', value: 10 },
      { field: 'amount', operator: 'gte', value: 15 },
      { field: 'amount', operator: 'lt', value: 1000 },
      { field: 'amount', operator: 'lte', value: 900 },
      { field: 'country', operator: 'in', value: ['US', 'CA'] },
      { field: 'country', operator: 'notIn', value: ['XX'] },
      { field: 'created_at', operator: 'between', value: ['2026-01-01', '2026-12-31'] },
      { field: 'email', operator: 'like', value: '%@example.com' },
    ],
    having: [{ field: 'revenue', operator: 'gt', value: 500 }],
    orderBy: [
      { field: 'revenue', direction: 'desc' },
      { field: 'region', direction: 'asc' },
    ],
    limit: 25,
  }

  const tsQuery = {
    table: 'events',
    dateField: 'occurred_at',
    interval: 'day',
    measures: [
      { field: '*', function: 'count', alias: 'events' },
      { field: 'value', function: 'sum', alias: 'total_val' },
    ],
    filters: [{ field: 'type', operator: 'eq', value: 'click' }],
    startDate: '2026-03-01T00:00:00.000Z',
    endDate: '2026-03-10T00:00:00.000Z',
  }

  const cronFieldCases = [
    ['*', 0, 5],
    ['1-3', 0, 5],
    ['0,4', 0, 5],
    ['*/2', 0, 6],
    ['2/3', 0, 10],
  ].map(([f, lo, hi]) => [...parseCronField(f, lo, hi)].sort((a, b) => a - b))

  const cronErrors = []
  for (const fn of [
    () => parseCronField('*/0', 0, 59),
    () => parseCronField('abc', 0, 59),
    () => cronMatches('* * * *', new Date('2026-03-04T10:15:00.000Z')),
  ]) {
    try {
      fn()
      cronErrors.push(null)
    } catch (e) {
      cronErrors.push(e.message)
    }
  }

  const d1 = new Date('2026-03-08T09:30:00.000Z') // Sunday
  const cronMatchResults = [
    cronMatches('30 9 * * 0', d1),
    cronMatches('30 9 * * 7', d1),
    cronMatches('30 9 15 * 0', d1), // Vixie OR: DOM=15 (false) OR DOW=0 (true) => true
    cronMatches('30 9 8 * 1', d1), // Vixie OR: DOM=8 (true) OR DOW=1 (false) => true
    cronMatches('30 9 15 * 1', d1), // both false => false
    cronMatches('0 9 * * *', d1),
  ]

  const dueChecks = [
    isScheduleDue(
      {
        id: '1',
        name: 'a',
        query: aggQuery,
        format: 'csv',
        schedule: '30 9 * * *',
        recipients: [],
        createdAt: null,
        lastRunAt: null,
      },
      d1,
    ),
    isScheduleDue(
      {
        id: '1',
        name: 'a',
        query: aggQuery,
        format: 'csv',
        schedule: '30 9 * * *',
        recipients: [],
        createdAt: null,
        lastRunAt: '2026-03-08T09:30:45.000Z',
      },
      d1,
    ),
    isScheduleDue(
      {
        id: '1',
        name: 'a',
        query: aggQuery,
        format: 'csv',
        schedule: '30 9 * * *',
        recipients: [],
        createdAt: null,
        lastRunAt: '2026-03-08T09:29:59.000Z',
      },
      d1,
    ),
  ]

  // Mock pool for provider methods
  const capturedSql = []
  const storedSchedules = []
  const pool = {
    async query(sql, params = []) {
      capturedSql.push({ sql, params })
      if (sql.startsWith('CREATE TABLE') || sql.startsWith('ALTER TABLE'))
        return { rows: [], rowCount: 0 }
      if (sql.startsWith('INSERT INTO')) {
        storedSchedules.push({
          id: params[0],
          name: params[1],
          query: params[2],
          format: params[3],
          schedule: params[4],
          recipients: params[5],
          created_at: '2026-03-01T00:00:00.000Z',
          last_run_at: null,
        })
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith('DELETE FROM')) {
        const idx = storedSchedules.findIndex((s) => s.id === params[0])
        if (idx >= 0) storedSchedules.splice(idx, 1)
        return { rows: [], rowCount: idx >= 0 ? 1 : 0 }
      }
      if (sql.startsWith('UPDATE')) {
        const row = storedSchedules.find((s) => s.id === params[1])
        if (row) row.last_run_at = params[0]
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('FROM "_reporting_schedules"')) {
        return { rows: storedSchedules.map((r) => ({ ...r })), rowCount: storedSchedules.length }
      }
      if (sql.includes('AS "total"')) {
        return { rows: [{ total: '2' }], rowCount: 1 }
      }
      if (sql.includes('date_trunc')) {
        return {
          rows: [
            { date: '2026-03-01T00:00:00.000Z', events: '5', total_val: 120.5 },
            { date: '2026-03-02T00:00:00.000Z', events: 3, total_val: '40' },
          ],
          rowCount: 2,
        }
      }
      if (sql.includes('"empty_tbl"')) {
        return { rows: [], rowCount: 0 }
      }
      return {
        rows: [
          { region: '=HYPERLINK("x")', delta: -42, note: 'a, "b"\nc' },
          { region: 'US', delta: '-3.14', note: '+cmd' },
        ],
        rowCount: 2,
      }
    },
  }
  setPool(pool)

  const provider = createProvider()
  await provider.aggregate(aggQuery)
  const builtAgg = capturedSql[0]
  const builtCount = capturedSql[1]
  capturedSql.length = 0
  await provider.aggregate({
    table: 'user-name; DROP TABLE x',
    measures: [{ field: '*', function: 'count' }],
  })
  const sanitizedSql = capturedSql[0].sql
  capturedSql.length = 0
  let badFilterError = null
  try {
    await provider.aggregate({
      table: 'orders',
      measures: [{ field: '*', function: 'count' }],
      filters: [{ field: 'a', operator: 'bogus', value: 1 }],
    })
  } catch (e) {
    badFilterError = e.message
  }
  let badIntervalError = null
  try {
    await provider.timeSeries({ ...tsQuery, interval: "day'; DROP TABLE users;--" })
  } catch (e) {
    badIntervalError = e.message
  }
  capturedSql.length = 0
  const aggRes = await provider.aggregate({
    table: 'sales',
    measures: [{ field: '*', function: 'count' }],
  })
  const builtSimpleCount = capturedSql[1]
  capturedSql.length = 0
  const tsRes = await provider.timeSeries(tsQuery)
  const builtTs = capturedSql[0]
  const expCsv = (
    await provider.export({ table: 'sales', measures: [{ field: '*', function: 'count' }] }, 'csv')
  ).toString('utf8')
  const expJson = (
    await provider.export({ table: 'sales', measures: [{ field: '*', function: 'count' }] }, 'json')
  ).toString('utf8')
  const expXlsx = (
    await provider.export({ table: 'sales', measures: [{ field: '*', function: 'count' }] }, 'xlsx')
  ).toString('utf8')
  const expEmptyXlsx = (
    await provider.export(
      { table: 'empty_tbl', measures: [{ field: '*', function: 'count' }] },
      'xlsx',
    )
  ).toString('utf8')
  const expTsCsv = (await provider.export(tsQuery, 'csv')).toString('utf8')

  const id1 = await provider.schedule({
    name: 'Due Report',
    query: { table: 'sales', measures: [{ field: '*', function: 'count' }] },
    format: 'csv',
    schedule: '30 9 * * *',
    recipients: ['ops@example.com'],
  })
  const id2 = await provider.schedule({
    name: 'Later Report',
    query: { table: 'sales', measures: [{ field: '*', function: 'count' }] },
    format: 'json',
    schedule: '0 22 * * *',
  })
  const id3 = await provider.schedule({
    name: 'Failing Report',
    query: { table: 'sales', measures: [{ field: '*', function: 'count' }] },
    format: 'csv',
    schedule: '30 9 * * *',
    recipients: ['fail@example.com'],
  })

  const deliveries = []
  const run1 = await provider.runDueReports(
    async (delivery) => {
      if (delivery.schedule.name === 'Failing Report') throw new Error('smtp-down')
      deliveries.push({
        name: delivery.schedule.name,
        format: delivery.format,
        recipients: delivery.recipients,
        body: delivery.data.toString('utf8'),
      })
    },
    { now: d1 },
  )
  // Second pass in the same minute skips already-delivered id1 and retries id3
  const run2 = await provider.runDueReports(
    async (delivery) => {
      deliveries.push({
        name: delivery.schedule.name,
        format: delivery.format,
        recipients: delivery.recipients,
        body: delivery.data.toString('utf8'),
      })
    },
    { now: d1 },
  )
  await provider.cancelSchedule(id2)
  const remainingNames = (await provider.listSchedules()).map((s) => ({
    name: s.name,
    hasLastRun: s.lastRunAt !== null,
  }))

  const normRun = (r) => ({
    delivered: r.delivered.map((id) =>
      id === id1 ? 'id1' : id === id2 ? 'id2' : id === id3 ? 'id3' : id,
    ),
    skipped: r.skipped.map((id) =>
      id === id1 ? 'id1' : id === id2 ? 'id2' : id === id3 ? 'id3' : id,
    ),
    failed: r.failed.map((f) => ({ id: f.id === id3 ? 'id3' : f.id, error: f.error })),
  })

  console.log(
    JSON.stringify({
      sanitizedSql,
      badIntervalError,
      builtAgg,
      builtCount,
      builtSimpleCount,
      badFilterError,
      builtTs,
      cronFieldCases,
      cronErrors,
      cronMatchResults,
      dueChecks,
      aggRes,
      tsRes,
      expCsv,
      expJson,
      expXlsx,
      expEmptyXlsx,
      expTsCsv,
      run1: normRun(run1),
      run2: normRun(run2),
      deliveries,
      remainingNames,
    }),
  )
}

async function runWorkflowDatabase() {
  const { setStore } = await import('@molecule/api-database')
  const {
    provider,
    registerGuard,
    registerAction,
    registerHook,
    hasGuard,
    hasAction,
    hasHook,
    clearWorkflowHandlers,
    WorkflowGuardRejectedError,
  } = await import('@molecule/api-workflow-database')

  clearWorkflowHandlers()
  const tables = new Map([
    ['workflows', []],
    ['workflow_instances', []],
    ['workflow_events', []],
  ])
  let seq = 0
  let tsCounter = 0
  const nextTs = () => `2026-03-04T10:00:0${++tsCounter}.000Z`

  const store = {
    async findById(table, id) {
      const row = (tables.get(table) ?? []).find((r) => r.id === id)
      return row ? { ...row } : null
    },
    async findOne(table, where) {
      const rows = await this.findMany(table, { where })
      return rows[0] ?? null
    },
    async findMany(table, opts = {}) {
      let rows = [...(tables.get(table) ?? [])]
      for (const cond of opts.where ?? []) {
        rows = rows.filter((r) => r[cond.field] === cond.value)
      }
      if (opts.orderBy?.length) {
        const { field, direction } = opts.orderBy[0]
        rows.sort((a, b) => {
          const cmp = String(a[field] ?? '').localeCompare(String(b[field] ?? ''))
          return direction === 'desc' ? -cmp : cmp
        })
      }
      return rows.map((r) => ({ ...r }))
    },
    async count(table) {
      return (tables.get(table) ?? []).length
    },
    async create(table, data) {
      const ts = nextTs()
      const row = { id: `${table}-${++seq}`, createdAt: ts, updatedAt: ts, ...data }
      tables.get(table).push(row)
      return { data: { ...row }, affected: 1 }
    },
    async updateById(table, id, data) {
      const row = (tables.get(table) ?? []).find((r) => r.id === id)
      if (!row) return { data: null, affected: 0 }
      Object.assign(row, data)
      return { data: { ...row }, affected: 1 }
    },
    async updateMany() {
      return { data: null, affected: 0 }
    },
    async deleteById() {
      return { data: null, affected: 0 }
    },
    async deleteMany() {
      return { data: null, affected: 0 }
    },
  }
  setStore(store)

  const wf = await provider.createWorkflow({
    name: 'Order Flow',
    initialState: 'draft',
    states: {
      draft: {
        onExit: 'exitDraft',
        transitions: {
          submit: { target: 'review', guard: 'hasAmount', action: 'stampSubmit' },
          brokenAction: { target: 'review', action: 'missingAct' },
          brokenGuard: { target: 'review', guard: 'missingGuard' },
          brokenHook: { target: 'badTarget' },
        },
      },
      review: {
        onEnter: 'enterReview',
        transitions: {
          approve: { target: 'approved' },
        },
      },
      badTarget: {
        onEnter: 'missingEnter',
        transitions: {},
      },
      approved: {
        transitions: {},
      },
    },
  })

  const fetchedWf = await provider.getWorkflow(wf.id)
  const missingWf = await provider.getWorkflow('nope')
  const listedCount = (await provider.listWorkflows()).length

  const inst = await provider.startInstance(wf.id, { owner: 'alice' })
  const stateBefore = await provider.getState(inst.id)
  const actionsBefore = await provider.getAvailableActions(inst.id)

  const errors = {}
  const capture = async (key, fn) => {
    try {
      await fn()
      errors[key] = null
    } catch (e) {
      errors[key] = {
        name: e.name,
        message: e.message,
        isGuardErr: e instanceof WorkflowGuardRejectedError,
      }
    }
  }

  await capture('missingWorkflowStart', () => provider.startInstance('wf-404'))
  await capture('missingInstanceTransition', () => provider.transition('inst-404', 'submit'))
  await capture('invalidAction', () => provider.transition(inst.id, 'fly'))
  await capture('unregisteredGuard', () => provider.transition(inst.id, 'brokenGuard'))

  const trace = []
  registerGuard('hasAmount', (ctx) => {
    trace.push(`guard:${ctx.fromState}->${ctx.toState}`)
    return Number(ctx.data.amount ?? 0) > 0
  })
  registerHook('exitDraft', (ctx) => {
    trace.push('onExit')
    ctx.data.exited = true
  })
  registerAction('stampSubmit', (ctx) => {
    trace.push('action')
    ctx.data.stamped = true
  })
  registerHook('enterReview', (ctx) => {
    trace.push('onEnter')
    ctx.data.entered = true
  })

  const registryFlags = [
    hasGuard('hasAmount'),
    hasAction('stampSubmit'),
    hasHook('enterReview'),
    hasGuard('other'),
  ]

  // Unregistered action & hook errors (verify exitDraft did NOT fire!)
  await capture('unregisteredAction', () => provider.transition(inst.id, 'brokenAction'))
  await capture('unregisteredHook', () => provider.transition(inst.id, 'brokenHook'))
  const traceAfterMissing = [...trace]

  // Guard rejects when amount <= 0
  await capture('guardRejected', () => provider.transition(inst.id, 'submit', { amount: 0 }))
  const stateAfterReject = await provider.getState(inst.id)

  // Happy path transition
  const afterSubmit = await provider.transition(inst.id, 'submit', { amount: 150 })
  const actionsAfterSubmit = await provider.getAvailableActions(inst.id)
  const afterApprove = await provider.transition(inst.id, 'approve')
  const history = (await provider.getHistory(inst.id)).map((e) => ({
    action: e.action,
    fromState: e.fromState,
    toState: e.toState,
    data: e.data ?? null,
  }))

  // Postgres JSONB (pre-parsed object columns) check
  const rawWf = tables.get('workflows')[0]
  rawWf.states = JSON.parse(rawWf.states)
  const fetchedJsonb = await provider.getWorkflow(wf.id)

  clearWorkflowHandlers()

  console.log(
    JSON.stringify({
      providerName: provider.name,
      wfName: fetchedWf.name,
      wfInitial: fetchedWf.initialState,
      missingWf,
      listedCount,
      stateBefore,
      actionsBefore,
      registryFlags,
      errors,
      traceAfterMissing,
      stateAfterReject,
      trace,
      afterSubmitState: afterSubmit.state,
      afterSubmitData: afterSubmit.data,
      actionsAfterSubmit,
      afterApproveState: afterApprove.state,
      history,
      jsonbRoundTrip: Object.keys(fetchedJsonb.states).sort(),
    }),
  )
}

async function runPermissionsCasbin() {
  const { createProvider } = await import('@molecule/api-permissions-casbin')

  const p = createProvider()
  const editor = await p.createRole({
    name: 'editor',
    description: 'Edits articles',
    permissions: [
      { id: 'p-read', action: 'read', resource: 'articles' },
      { action: 'write', resource: 'articles' },
      { action: 'write', resource: 'articles' }, // duplicate policy dedup
    ],
  })
  const viewer = await p.createRole({
    name: 'viewer',
    permissions: [{ id: 'p-view', action: 'read', resource: 'reports', conditions: {} }],
  })

  await p.assign('alice', 'editor')
  await p.assign('editor', 'viewer') // transitive role inheritance!
  await p.assign('bob', 'orphan-role') // role not in metadata store

  const canChecks1 = {
    aliceReadArticles: await p.can('alice', 'read', 'articles'),
    aliceWriteArticles: await p.can('alice', 'write', 'articles'),
    aliceReadReportsInherited: await p.can('alice', 'read', 'reports'),
    aliceDeleteArticles: await p.can('alice', 'delete', 'articles'),
    bobReadArticles: await p.can('bob', 'read', 'articles'),
  }

  const aliceRoles = (await p.getRoles('alice')).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    permCount: r.permissions.length,
  }))
  const bobRoles = await p.getRoles('bob')

  await p.addPermission('editor', { id: 'p-pub', action: 'publish', resource: 'articles' })
  await p.addPermission('orphan-role', { action: 'inspect', resource: 'logs' })
  const canPublishBefore = await p.can('alice', 'publish', 'articles')
  const orphanPerms = await p.getPermissions('orphan-role')

  await p.removePermission('editor', 'p-pub')
  const canPublishAfter = await p.can('alice', 'publish', 'articles')

  await p.revoke('alice', 'editor')
  const aliceAfterRevoke = await p.can('alice', 'read', 'articles')

  await p.assign('carol', 'viewer')
  await p.deleteRole(viewer.id)
  const carolAfterDelete = await p.can('carol', 'read', 'reports')

  // Guard rails: scope + ABAC conditions
  const errors = {}
  const capture = async (key, fn) => {
    try {
      await fn()
      errors[key] = null
    } catch (e) {
      errors[key] = e.message
    }
  }
  await capture('assignScope', () => p.assign('alice', 'editor', 'org-1'))
  await capture('revokeScope', () => p.revoke('alice', 'editor', 'org-1'))
  await capture('createRoleAbac', () =>
    p.createRole({
      name: 'bad-role',
      permissions: [
        { action: 'read', resource: 'docs' },
        { action: 'delete', resource: 'docs', conditions: { ownerOnly: true } },
      ],
    }),
  )
  const badRolePermsAfterReject = await p.getPermissions('bad-role')
  await capture('addPermAbac', () =>
    p.addPermission('editor', {
      action: 'delete',
      resource: 'articles',
      conditions: { own: true },
    }),
  )

  // File-backed policyPath + custom modelText (keyMatch + root superuser)
  const dir = mkdtempSync(join(tmpdir(), 'mol-casbin-'))
  try {
    const policyPath = join(dir, 'policy.csv')
    writeFileSync(policyPath, 'p, admin, *, /api/*\ng, dave, admin\n', 'utf8')
    const customModel = `
[request_definition]
r = sub, act, obj
[policy_definition]
p = sub, act, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = r.sub == "root" || (g(r.sub, p.sub) && keyMatch(r.obj, p.obj) && (p.act == "*" || r.act == p.act))
`.trim()
    const pFile = createProvider({ modelText: customModel, policyPath })
    const customChecks = {
      daveApi: await pFile.can('dave', 'DELETE', '/api/users/1'),
      daveOther: await pFile.can('dave', 'GET', '/public/info'),
      rootAnything: await pFile.can('root', 'ANY', '/anything'),
    }
    console.log(
      JSON.stringify({
        editorId: editor.id,
        editorPermCount: editor.permissions.length,
        hasAutoPermId: /^perm-\d+-[a-z0-9]{6}$/.test(editor.permissions[1].id),
        canChecks1,
        aliceRoles,
        bobRoles,
        canPublishBefore,
        orphanPerms,
        canPublishAfter,
        aliceAfterRevoke,
        carolAfterDelete,
        errors,
        badRolePermsAfterReject,
        customChecks,
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function runImportExportCsv() {
  const { setStore } = await import('@molecule/api-database')
  const { createProvider, parseCSV, formatCSV, formatExcel } =
    await import('@molecule/api-import-export-csv')

  const parsedComplex = parseCSV(
    '\uFEFFname,note,age\r\n"Alice ""A""",hello,30\n\nBob,"line1\nline2, ok",25\n',
  )
  const parsedSemi = parseCSV('a;b\n1;2\n3;4', ';')
  let maxRowsError = null
  try {
    parseCSV('h\n1\n2\n3', ',', 2)
  } catch (e) {
    maxRowsError = e.message
  }

  const csvFormatted = formatCSV([
    {
      name: '=HYPERLINK("evil")',
      negNum: -10,
      negStr: '-25.5',
      plus: '+cmd',
      tab: '\tfoo',
      quote: 'a,"b"',
    },
    { name: 'Normal', negNum: 42, negStr: '100', plus: '@SUM(A1)', tab: 'ok', quote: 'plain' },
  ])
  const csvEmpty = formatCSV([])
  const excelFormatted = formatExcel([{ a: 'x & <y>', b: 7 }])
  const excelEmpty = formatExcel([])

  const inserted = []
  const store = {
    async create(_table, data) {
      if (data.email === 'dup@example.com')
        throw new Error('duplicate key value violates unique constraint')
      if (data.email === 'bad@example.com') throw new Error('invalid email')
      inserted.push({ ...data })
      return { data, affected: 1 }
    },
    async findMany(_table, opts = {}) {
      let rows = [...inserted]
      for (const c of opts.where ?? []) {
        rows = rows.filter((r) => {
          if (c.operator === '=') return r[c.field] === c.value
          if (c.operator === '!=') return r[c.field] !== c.value
          if (c.operator === 'in') return c.value.includes(r[c.field])
          return true
        })
      }
      if (opts.limit !== undefined) rows = rows.slice(0, opts.limit)
      return rows
    },
  }
  setStore(store)

  const provider = createProvider({ maxImportBytes: 256, maxImportRows: 10, maxExportRows: 50 })
  const progressEvents = []
  const csvText =
    'full_name,email,active\nAlice,alice@example.com,yes\nDup,dup@example.com,yes\nSkip,skip@example.com,no\nBad,bad@example.com,yes\n'
  const impRes = await provider.importCSV('users', Buffer.from(csvText, 'utf8'), {
    batchSize: 2,
    skipDuplicates: true,
    mapping: { full_name: 'name' },
    validateRow: (row) => row.active === 'yes',
    onProgress: (p) => progressEvents.push(p),
  })
  const jobAfterComplete = await provider.getJobStatus(impRes.jobId)
  const unknownJob = await provider.getJobStatus('unknown-job')

  let tooLargeError = null
  try {
    await provider.importCSV('users', Buffer.from('a\n' + 'x'.repeat(300), 'utf8'))
  } catch (e) {
    tooLargeError = e.message
  }

  const jsonImp = await provider.importJSON('users', [
    { name: 'Carol', email: 'carol@example.com' },
    'primitive',
  ])
  const exportedCsv = (
    await provider.exportCSV('users', {
      columns: ['name', 'email'],
      filters: [{ field: 'name', operator: 'in', value: ['Alice', 'Carol'] }],
    })
  ).toString('utf8')
  const exportedJson = await provider.exportJSON('users', { limit: 2 })
  const exportedExcel = (
    await provider.exportExcel('users', { columns: ['name', 'email'], limit: 1 })
  ).toString('utf8')

  console.log(
    JSON.stringify({
      parsedComplex,
      parsedSemi,
      maxRowsError,
      csvFormatted,
      csvEmpty,
      excelFormatted,
      excelEmpty,
      impSummary: {
        totalRows: impRes.totalRows,
        importedRows: impRes.importedRows,
        skippedRows: impRes.skippedRows,
        errors: impRes.errors,
      },
      progressEvents,
      jobStatus: jobAfterComplete.status,
      unknownJob,
      tooLargeError,
      jsonImpSummary: {
        totalRows: jsonImp.totalRows,
        importedRows: jsonImp.importedRows,
        skippedRows: jsonImp.skippedRows,
        errors: jsonImp.errors,
      },
      inserted,
      exportedCsv,
      exportedJson,
      exportedExcel,
    }),
  )
}

async function runParacrineFile() {
  const { createProvider } = await import('@molecule/api-paracrine-file')
  const dir = mkdtempSync(join(tmpdir(), 'mol-paracrine-'))
  try {
    const p = createProvider({ rootDir: dir })

    const errors = {}
    const capture = async (key, fn) => {
      try {
        await fn()
        errors[key] = null
      } catch (e) {
        errors[key] = e.message
      }
    }

    await capture('badSender', () => p.send({ from: '../bad', to: 'bob', body: 'x' }))
    await capture('badRecipient', () => p.send({ from: 'alice', to: 'a/b', body: 'x' }))
    await capture('badMessageId', () => p.ack('../escape', 'bob'))
    await capture('badSince', () => p.receive({ for: 'bob', since: 'not-a-date' }))
    await capture('badPurgeBefore', () => p.purge({ before: 'not-a-date' }))
    await capture('badClaimSince', () => p.claimPending('bob', { since: 'not-a-date' }))

    // Register bob first, send broadcast + direct messages
    const initialPending = await p.pending('bob')
    const mBroadcast = await p.send({
      from: 'alice',
      to: '*',
      subject: 'sys:ping',
      body: 'all hands',
    })
    const mDirect1 = await p.send({ from: 'alice', to: 'bob', subject: 'task:1', body: 'first' })
    const mDirect2 = await p.send({
      from: 'alice',
      to: 'bob',
      subject: 'other:2',
      body: 'second',
      threadId: mDirect1.id,
    })

    const idPatternOk = /^[a-z0-9]+-[a-z0-9]{13}-[a-f0-9-]{36}$/.test(mDirect1.id)
    const pendingBefore = await p.pending('bob')
    const recvAll = (await p.receive({ for: 'bob' })).map((m) => m.body)
    const recvPrefix = (await p.receive({ for: 'bob', subjectPrefix: 'task:' })).map((m) => m.body)

    // Claim pending: direct (group 0) must come BEFORE broadcast (group 1)!
    const claim1 = await p.claimPending('bob', { limit: 2 })
    const claimedBodies1 = claim1.claims.map((c) => c.message.body)
    const hidden1 = claim1.hidden

    // Wrong claim token is ignored; right token acknowledges and writes .delivered receipt
    await p.acknowledgeClaims(
      [{ messageId: claim1.claims[0].messageId, recipientId: 'bob', claimToken: 'wrong-token' }],
      'bob',
    )
    const readsAfterWrongToken = await p.reads(claim1.claims[0].messageId)
    await p.acknowledgeClaims([claim1.claims[0]], 'bob')
    const readsAfterDeliveryAck = (await p.reads(claim1.claims[0].messageId)).map((r) => r.by)

    // Release second claim back to pending
    await p.releaseClaims([claim1.claims[1]])
    const pendingAfterRelease = (await p.pending('bob')).length

    // Read ack + unreadOnly
    await p.ack(mDirect1.id, 'bob')
    const readsAfterBoth = (await p.reads(mDirect1.id)).map((r) => r.by)
    const unreadAfterAck = (await p.receive({ for: 'bob', unreadOnly: true })).map((m) => m.body)

    // Reopen store to verify durability on disk
    p.close()
    const p2 = createProvider({ rootDir: dir })
    const persistedBodies = (await p2.receive({ for: 'bob' })).map((m) => m.body)
    const purgedCount = await p2.purge({
      before: '2099-01-01T00:00:00.000Z',
      includeReceipts: false,
    })
    const readsPreservedAfterPurge = (await p2.reads(mDirect1.id)).map((r) => r.by)
    p2.close()

    // Legacy plain-file import + quarantine of aged malformed file
    const legacyDir = mkdtempSync(join(tmpdir(), 'mol-paracrine-legacy-'))
    try {
      mkdirSync(join(legacyDir, 'pending', 'agent-a'), { recursive: true })
      mkdirSync(join(legacyDir, 'messages', 'agent-a'), { recursive: true })
      mkdirSync(join(legacyDir, 'reads', 'legacy-msg-1'), { recursive: true })
      writeFileSync(
        join(legacyDir, 'messages', 'agent-a', 'legacy-msg-1.json'),
        JSON.stringify({
          id: 'legacy-msg-1',
          from: 'sender-1',
          to: 'agent-a',
          subject: 'hi',
          body: 'from-legacy',
          sentAt: '2026-01-01T00:00:00.000Z',
        }),
      )
      writeFileSync(
        join(legacyDir, 'reads', 'legacy-msg-1', 'agent-a.json'),
        JSON.stringify({ at: '2026-01-01T01:00:00.000Z' }),
      )
      const corruptPath = join(legacyDir, 'messages', 'agent-a', 'broken.json')
      writeFileSync(corruptPath, '{not valid json')
      const oldTime = new Date(Date.now() - 120_000)
      utimesSync(corruptPath, oldTime, oldTime)

      const pLegacy = createProvider({ rootDir: legacyDir })
      const legacyMsgs = await pLegacy.receive({ for: 'agent-a' })
      const legacyUnread = await pLegacy.receive({ for: 'agent-a', unreadOnly: true })
      const legacyReads = await pLegacy.reads('legacy-msg-1')
      const legacyStatus = await pLegacy.status()
      pLegacy.close()

      console.log(
        JSON.stringify({
          providerName: p.name,
          errors,
          initialPending,
          idPatternOk,
          pendingBeforeCount: pendingBefore.length,
          pendingHasJsonSuffix: pendingBefore.every((n) => n.endsWith('.json')),
          recvAll,
          recvPrefix,
          claimedBodies1,
          hidden1,
          readsAfterWrongToken,
          readsAfterDeliveryAck,
          pendingAfterRelease,
          readsAfterBoth,
          unreadAfterAck,
          persistedBodies,
          purgedCount,
          readsPreservedAfterPurge,
          legacyImportedBody: legacyMsgs.map((m) => m.body),
          legacyUnreadCount: legacyUnread.length,
          legacyReads,
          legacyUnreadableCount: legacyStatus.unreadableLegacyFiles.length,
          legacyUnreadableBasename: legacyStatus.unreadableLegacyFiles.map((f) =>
            f.slice(legacyDir.length + 1),
          ),
        }),
      )
    } finally {
      rmSync(legacyDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

switch (mode) {
  case 'compliance-gdpr':
    await runComplianceGdpr()
    break
  case 'reporting-database':
    await runReportingDatabase()
    break
  case 'workflow-database':
    await runWorkflowDatabase()
    break
  case 'permissions-casbin':
    await runPermissionsCasbin()
    break
  case 'import-export-csv':
    await runImportExportCsv()
    break
  case 'paracrine-file':
    await runParacrineFile()
    break
  default:
    throw new Error(`Unknown mode: ${mode}`)
}
