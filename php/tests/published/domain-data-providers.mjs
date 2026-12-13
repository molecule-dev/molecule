import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider as createGdpr } from '@molecule/api-compliance-gdpr'
import { createProvider as createMarkdown } from '@molecule/api-content-markdown'
import {
  createProvider as createCsv,
  parseCSV,
  formatCSV,
  formatExcel,
} from '@molecule/api-import-export-csv'
import { createProvider as createTenancy, runWithTenant } from '@molecule/api-multi-tenancy-schema'
import {
  createProvider as createReporting,
  cronMatches,
  isScheduleDue,
} from '@molecule/api-reporting-database'
import {
  provider as workflow,
  registerGuard,
  registerAction,
  registerHook,
  clearWorkflowHandlers,
} from '@molecule/api-workflow-database'
import { setPool, setStore } from '@molecule/api-database'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

function makeMemoryStore() {
  const tables = new Map()
  let seq = 1
  const getTable = (t) => {
    if (!tables.has(t)) tables.set(t, [])
    return tables.get(t)
  }
  return {
    tables,
    store: {
      findById: async (t, id) => getTable(t).find((r) => r.id === id) ?? null,
      findOne: async (t, where) =>
        getTable(t).find((r) => where.every((w) => r[w.field] === w.value)) ?? null,
      findMany: async (t, opts = {}) => {
        let rows = [...getTable(t)]
        if (opts.where) {
          rows = rows.filter((r) =>
            opts.where.every((w) => {
              if (w.operator === '=') return r[w.field] === w.value
              if (w.operator === '>') return r[w.field] > w.value
              return true
            }),
          )
        }
        if (opts.orderBy?.length) {
          const { field, direction } = opts.orderBy[0]
          rows.sort((a, b) => {
            const cmp = String(a[field] ?? '').localeCompare(String(b[field] ?? ''))
            return direction === 'desc' ? -cmp : cmp
          })
        }
        if (opts.limit !== undefined) rows = rows.slice(0, opts.limit)
        if (opts.select?.length) {
          rows = rows.map((r) => Object.fromEntries(opts.select.map((k) => [k, r[k]])))
        }
        return rows
      },
      count: async (t) => getTable(t).length,
      create: async (t, data) => {
        const now = '2026-12-10T00:00:00.000Z'
        const row = { id: `${t}_${seq++}`, createdAt: now, updatedAt: now, ...data }
        getTable(t).push(row)
        return { data: row, affected: 1 }
      },
      updateById: async (t, id, data) => {
        const list = getTable(t)
        const idx = list.findIndex((r) => r.id === id)
        if (idx === -1) return { data: null, affected: 0 }
        list[idx] = { ...list[idx], ...data }
        return { data: list[idx], affected: 1 }
      },
      updateMany: async () => ({ data: null, affected: 0 }),
      deleteById: async () => ({ data: null, affected: 0 }),
      deleteMany: async () => ({ data: null, affected: 0 }),
    },
  }
}

if (kind === 'compliance-gdpr') {
  const deleted = []
  const gdpr = createGdpr({
    categories: ['profile', 'preferences', 'billing', 'activity'],
    legalObligationCategories: ['billing'],
    dataCollectors: [
      {
        category: 'profile',
        collect: async (u) => ({ id: u, name: 'Alice' }),
        delete: async (u) => {
          deleted.push(`profile:${u}`)
        },
      },
      {
        category: 'preferences',
        collect: async () => ({ theme: 'dark' }),
        delete: async (u) => {
          deleted.push(`preferences:${u}`)
        },
      },
      { category: 'billing', collect: async () => ({ plan: 'pro' }) },
    ],
  })
  await gdpr.setConsent('u1', { purpose: 'marketing', granted: true, legalBasis: 'consent' })
  await gdpr.setConsent('u1', {
    purpose: 'invoicing',
    granted: true,
    legalBasis: 'legal_obligation',
  })
  const exported = await gdpr.exportUserData('u1')
  const delPartial = await gdpr.deleteUserData('u1')
  const consentAfter = await gdpr.getConsent('u1')
  const logActivities = (await gdpr.getDataProcessingLog('u1')).map((e) => ({
    activity: e.activity,
    category: e.category,
    legalBasis: e.legalBasis,
    processor: e.processor,
  }))
  console.log(
    JSON.stringify(
      normalize({
        exportCategories: exported.categories,
        exportProfile: exported.data.profile,
        exportBilling: exported.data.billing,
        exportConsentsCount: exported.data.consents.length,
        delStatus: delPartial.status,
        deletedCategories: delPartial.deletedCategories,
        retainedCategories: delPartial.retainedCategories,
        deletedHooks: deleted,
        remainingConsents: consentAfter.consents.map((c) => ({
          purpose: c.purpose,
          granted: c.granted,
          legalBasis: c.legalBasis,
        })),
        logActivities,
      }),
    ),
  )
} else if (kind === 'content-markdown') {
  const dir = mkdtempSync(join(tmpdir(), 'md-ref-'))
  try {
    mkdirSync(join(dir, 'nested'))
    writeFileSync(
      join(dir, 'first.md'),
      '---\ntitle: First Post\nslug: custom-first\ndate: 2026-12-01\ntags: [news, release]\n---\n\nHello **world**.\n',
    )
    writeFileSync(
      join(dir, 'nested', 'second.markdown'),
      '---\ntitle: Second Post\ndate: 2026-12-05\ndraft: true\n---\nDraft body\n',
    )
    writeFileSync(
      join(dir, 'nested', 'third.md'),
      '---\ntitle: Third Post\ndate: 2026-12-03\n---\nThird body\n',
    )
    const p = createMarkdown()
    const published = await p.readDirectory(dir, { requiredFields: ['title'] })
    const withDrafts = await p.readDirectory(dir, { includeDrafts: true })
    let errCode = ''
    try {
      p.parse({ path: 'bad.md', source: '---\ntitle: Unclosed' })
    } catch (e) {
      errCode = e.code
    }
    let missingReq = ''
    try {
      p.parse(
        { path: 'noreq.md', source: '---\nslug: ok\n---\nbody' },
        { requiredFields: ['title'] },
      )
    } catch (e) {
      missingReq = e.reason
    }
    const stripPath = (r) => ({
      slug: r.slug,
      title: r.title,
      date: r.date,
      draft: r.draft,
      body: r.body,
      frontMatter: r.frontMatter,
    })
    console.log(
      JSON.stringify(
        normalize({
          published: published.map(stripPath),
          withDrafts: withDrafts.map(stripPath),
          errCode,
          missingReq,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (kind === 'import-export-csv') {
  const { store } = makeMemoryStore()
  setStore(store)
  const provider = createCsv({ maxImportBytes: 1024, maxImportRows: 10 })
  const parsed = parseCSV(
    '\uFEFFname,note,amount\nAlice,"Hello, ""World""",-42.5\nBob,=HYPERLINK("http://evil"),100\n',
  )
  const imp = await provider.importCSV(
    'items',
    Buffer.from(
      'name,note,amount\nAlice,"Hello, ""World""",-42.5\nBob,=HYPERLINK("http://evil"),100\n',
    ),
    {
      mapping: { name: 'title' },
      validateRow: (row) => row.title !== '',
    },
  )
  const exportedCsv = (
    await provider.exportCSV('items', {
      columns: ['title', 'note', 'amount'],
      orderBy: [{ field: 'title', direction: 'asc' }],
    })
  ).toString('utf8')
  const exportedExcel = (
    await provider.exportExcel('items', {
      columns: ['title', 'note', 'amount'],
      orderBy: [{ field: 'title', direction: 'asc' }],
    })
  ).toString('utf8')
  const job = await provider.getJobStatus(imp.jobId)
  let tooBigErr = ''
  try {
    await provider.importCSV('items', Buffer.from('a'.repeat(2000)))
  } catch (e) {
    tooBigErr = e.message
  }
  console.log(
    JSON.stringify(
      normalize({
        parsed,
        importCounts: {
          totalRows: imp.totalRows,
          importedRows: imp.importedRows,
          skippedRows: imp.skippedRows,
          errors: imp.errors,
        },
        exportedCsv,
        exportedExcel,
        jobStatus: job.status,
        tooBigErr,
      }),
    ),
  )
} else if (kind === 'multi-tenancy-schema') {
  const p = createTenancy({
    resolveAuthorizedTenantIds: (req) => req.authorizedTenants ?? [],
  })
  const t1 = await p.createTenant({ name: 'Acme', metadata: { tier: 'pro' } })
  const scoped = runWithTenant(t1.id, () => {
    const before = p.getTenant()
    p.setTenant('other')
    return { before, after: p.getTenant() }
  })
  const outside = p.getTenant()
  let outsideSetErr = ''
  try {
    p.setTenant('x')
  } catch (e) {
    outsideSetErr = e.message
  }

  const mw = p.getTenantMiddleware()
  const runMw = async (req) => {
    let status = 200
    let body = null
    let activeInNext = null
    const res = {
      status(c) {
        status = c
        return this
      },
      json(b) {
        body = b
        return this
      },
    }
    await mw(req, res, () => {
      activeInNext = p.getTenant()
    })
    return { status, body, activeInNext }
  }
  const rMissing = await runMw({ headers: {} })
  const rForbidden = await runMw({
    headers: { 'x-tenant-id': t1.id },
    authorizedTenants: ['other'],
  })
  const rOk = await runMw({ headers: { 'x-tenant-id': t1.id }, authorizedTenants: [t1.id] })
  const rNotFound = await runMw({
    headers: { 'x-tenant-id': 'ghost' },
    authorizedTenants: ['ghost'],
  })
  await p.deleteTenant(t1.id)
  const remaining = (await p.listTenants()).length
  console.log(
    JSON.stringify(
      normalize({
        scoped,
        outside,
        outsideSetErr,
        rMissing,
        rForbidden: {
          status: rForbidden.status,
          body: rForbidden.body.error.replace(t1.id, '<ID>'),
        },
        rOk: { status: rOk.status, matched: rOk.activeInNext === t1.id },
        rNotFound,
        remaining,
      }),
    ),
  )
} else if (kind === 'reporting-database') {
  const aggQ = {
    table: 'orders',
    dimensions: ['region'],
    measures: [
      { field: 'amount', function: 'sum', alias: 'total_rev' },
      { field: '*', function: 'count', alias: 'order_count' },
    ],
    filters: [
      { field: 'status', operator: 'in', value: ['paid', 'shipped'] },
      { field: 'amount', operator: 'between', value: [10, 500] },
    ],
    having: [{ field: 'total_rev', operator: 'gte', value: 100 }],
    orderBy: [{ field: 'total_rev', direction: 'desc' }],
    limit: 50,
  }

  const executed = []
  setPool({
    query: async (sql, params = []) => {
      executed.push({ sql: sql.trim(), params })
      if (sql.includes('COUNT(*) AS "total"')) return { rows: [{ total: '2' }], rowCount: 1 }
      if (sql.includes('date_trunc'))
        return { rows: [{ date: '2026-01-01T00:00:00.000Z', rev: '150' }], rowCount: 1 }
      if (sql.includes('FROM "_reporting_schedules"')) {
        return {
          rows: [
            {
              id: 'sch_1',
              name: 'Daily',
              query: JSON.stringify(aggQ),
              format: 'csv',
              schedule: '0 9 * * 1-5',
              recipients: JSON.stringify(['ops@example.com']),
              created_at: '2026-01-01T00:00:00.000Z',
              last_run_at: null,
            },
          ],
          rowCount: 1,
        }
      }
      return {
        rows: [
          { region: 'us', total_rev: 250, order_count: 3 },
          { region: '=SUM(A1)', total_rev: 120, order_count: 1 },
        ],
        rowCount: 2,
      }
    },
    connect: async () => {
      throw new Error('unused')
    },
    end: async () => {},
  })
  const provider = createReporting()
  const aggRes = await provider.aggregate(aggQ)
  const tsRes = await provider.timeSeries({
    table: 'orders',
    dateField: 'created_at',
    interval: 'day',
    measures: [{ field: 'amount', function: 'sum', alias: 'rev' }],
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  })
  const csvOut = (await provider.export(aggQ, 'csv')).toString('utf8')
  const xlsxOut = (await provider.export(aggQ, 'xlsx')).toString('utf8')
  const delivered = []
  const runDue = await provider.runDueReports(
    async (payload) => {
      delivered.push({
        id: payload.schedule.id,
        format: payload.format,
        recipients: payload.recipients,
        csv: payload.data.toString('utf8'),
      })
    },
    { now: new Date('2026-12-11T09:00:00.000Z') }, // Friday 09:00 UTC
  )
  const cronChecks = [
    cronMatches('0 9 * * 1-5', new Date('2026-12-11T09:00:00Z')),
    cronMatches('0 9 * * 1-5', new Date('2026-12-12T09:00:00Z')),
    cronMatches('*/15 * * * 7', new Date('2026-12-13T10:30:00Z')),
    isScheduleDue(
      {
        id: '1',
        name: 'a',
        query: aggQ,
        format: 'csv',
        schedule: '0 9 * * *',
        recipients: [],
        createdAt: null,
        lastRunAt: '2026-12-11T09:00:10Z',
      },
      new Date('2026-12-11T09:00:45Z'),
    ),
  ]
  console.log(
    JSON.stringify(
      normalize({
        executed: executed.slice(0, 3),
        aggRes,
        tsRes,
        csvOut,
        xlsxOut,
        runDue,
        delivered,
        cronChecks,
      }),
    ),
  )
} else if (kind === 'workflow-database') {
  clearWorkflowHandlers()
  const { store } = makeMemoryStore()
  setStore(store)
  const order = []
  registerGuard('hasReviewer', (ctx) => Boolean(ctx.data.reviewer))
  registerHook('onDraftExit', (ctx) => {
    order.push(`exit:${ctx.fromState}`)
  })
  registerAction('stampSubmitted', (ctx) => {
    order.push(`action:${ctx.action}`)
    ctx.data.stamped = true
  })
  registerHook('onReviewEnter', (ctx) => {
    order.push(`enter:${ctx.toState}`)
  })

  const wf = await workflow.createWorkflow({
    name: 'Document Approval',
    initialState: 'draft',
    states: {
      draft: {
        onExit: 'onDraftExit',
        transitions: {
          submit: { target: 'review', guard: 'hasReviewer', action: 'stampSubmitted' },
        },
      },
      review: {
        onEnter: 'onReviewEnter',
        transitions: { approve: { target: 'approved' } },
      },
      approved: { transitions: {} },
    },
  })
  const inst = await workflow.startInstance(wf.id, { docId: 'd1' })
  let guardErr = ''
  try {
    await workflow.transition(inst.id, 'submit')
  } catch (e) {
    guardErr = `${e.name}:${e.guard}`
  }
  const afterSubmit = await workflow.transition(inst.id, 'submit', { reviewer: 'bob' })
  const state = await workflow.getState(inst.id)
  const actions = await workflow.getAvailableActions(inst.id)
  const history = (await workflow.getHistory(inst.id)).map((e) => ({
    action: e.action,
    fromState: e.fromState,
    toState: e.toState,
    data: e.data,
  }))
  console.log(
    JSON.stringify(
      normalize({
        wfName: wf.name,
        initialState: inst.state,
        guardErr,
        afterSubmitState: afterSubmit.state,
        afterSubmitData: afterSubmit.data,
        state,
        actions,
        order,
        history,
      }),
    ),
  )
}
