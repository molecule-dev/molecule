import { text as readStdin } from 'node:stream/consumers'
import { setStore } from '@molecule/api-database'
import * as statusPage from '@molecule/api-resource-status-page'
import * as thread from '@molecule/api-resource-thread'
import * as versionHistory from '@molecule/api-resource-version-history'
import * as workspace from '@molecule/api-resource-workspace'

function createMemStore() {
  const tables = new Map()
  let seq = 1
  let tick = 1_700_000_000_000
  const rowsOf = (t) => {
    if (!tables.has(t)) tables.set(t, [])
    return tables.get(t)
  }
  const matchCond = (row, cond) => {
    const v = row[cond.field]
    switch (cond.operator) {
      case '=':
        return v === cond.value
      case '!=':
        return v !== cond.value
      case '>':
        return String(v ?? '') > String(cond.value ?? '')
      case 'in':
        return Array.isArray(cond.value) && cond.value.includes(v)
      case 'is_null':
        return v === null || v === undefined
      case 'is_not_null':
        return v !== null && v !== undefined
      default:
        return true
    }
  }
  const filter = (t, where = []) => rowsOf(t).filter((r) => where.every((c) => matchCond(r, c)))
  const applyOrder = (rows, orderBy = []) => {
    if (!orderBy.length) return rows
    return [...rows].sort((a, b) => {
      for (const o of orderBy) {
        const av = a[o.field]
        const bv = b[o.field]
        if (av === bv) continue
        if (typeof av === 'number' && typeof bv === 'number') {
          return o.direction === 'desc' ? bv - av : av - bv
        }
        const cmp = String(av ?? '').localeCompare(String(bv ?? ''))
        if (cmp !== 0) return o.direction === 'desc' ? -cmp : cmp
      }
      return 0
    })
  }
  return {
    async findById(t, id) {
      const r = rowsOf(t).find((x) => x.id === id)
      return r ? { ...r } : null
    },
    async findOne(t, where = []) {
      const r = filter(t, where)[0]
      return r ? { ...r } : null
    },
    async findMany(t, opts = {}) {
      let rows = filter(t, opts.where ?? [])
      rows = applyOrder(rows, opts.orderBy ?? [])
      const off = opts.offset ?? 0
      const lim = opts.limit ?? rows.length
      return rows.slice(off, off + lim).map((r) => ({ ...r }))
    },
    async count(t, where = []) {
      return filter(t, where).length
    },
    async create(t, data) {
      const now = new Date((tick += 1000)).toISOString()
      const row = {
        id: data.id ?? `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`,
        createdAt: now,
        updatedAt: now,
        ...data,
      }
      rowsOf(t).push(row)
      return { data: { ...row }, affected: 1 }
    },
    async updateById(t, id, data) {
      const r = rowsOf(t).find((x) => x.id === id)
      if (!r) return { data: null, affected: 0 }
      Object.assign(r, data)
      return { data: { ...r }, affected: 1 }
    },
    async updateMany(t, where, data) {
      const matched = filter(t, where)
      for (const r of matched) Object.assign(r, data)
      return { affected: matched.length }
    },
    async deleteById(t, id) {
      const rows = rowsOf(t)
      const idx = rows.findIndex((x) => x.id === id)
      if (idx < 0) return { affected: 0 }
      rows.splice(idx, 1)
      return { affected: 1 }
    },
    async deleteMany(t, where) {
      const rows = rowsOf(t)
      const before = rows.length
      const keep = rows.filter((r) => !where.every((c) => matchCond(r, c)))
      tables.set(t, keep)
      return { affected: before - keep.length }
    },
  }
}

const store = createMemStore()
setStore(store)

const kind = (process.argv[2] ?? (await readStdin(process.stdin))).trim()

if (kind === 'status-page') {
  const adminRes = { locals: { session: { userId: 'a1', isAdmin: true } } }
  const userRes = { locals: { session: { userId: 'u1' } } }
  const createSvc = statusPage.handlers.createService(statusPage.resource)
  const getStat = statusPage.handlers.getStatus(statusPage.resource)
  const createInc = statusPage.handlers.createIncident(statusPage.resource)
  const updateInc = statusPage.handlers.updateIncident(statusPage.resource)
  const getUp = statusPage.handlers.getUptime(statusPage.resource)

  const denied = await createSvc({ body: { name: 'API', url: 'https://api.example.com' } }, userRes)
  const badUrl = await createSvc({ body: { name: 'API', url: 'ftp://api.example.com' } }, adminRes)
  const credUrl = await createSvc(
    { body: { name: 'API', url: 'https://user:pass@api.example.com' } },
    adminRes,
  )
  const s1 = await createSvc({ body: { name: 'API', url: 'https://api.example.com' } }, adminRes)
  const s2 = await createSvc({ body: { name: 'Web', url: 'https://web.example.com' } }, adminRes)
  const st0 = await getStat({})
  await store.create('checks', {
    serviceId: s1.body.props.id,
    status: 'up',
    latencyMs: 42,
    checkedAt: '2026-01-01T00:00:00.000Z',
  })
  await store.create('checks', {
    serviceId: s2.body.props.id,
    status: 'degraded',
    latencyMs: 500,
    checkedAt: '2026-01-01T00:00:01.000Z',
  })
  const stDeg = await getStat({})
  await store.create('checks', {
    serviceId: s2.body.props.id,
    status: 'down',
    latencyMs: 0,
    checkedAt: '2026-01-01T00:00:02.000Z',
  })
  const stDown = await getStat({})
  const incMiss = await createInc(
    {
      body: {
        serviceId: '11111111-1111-4111-8111-111111111111',
        title: 'Outage',
        severity: 'major',
        status: 'investigating',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    adminRes,
  )
  const incOk = await createInc(
    {
      body: {
        serviceId: s1.body.props.id,
        title: 'Outage',
        severity: 'major',
        status: 'investigating',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    adminRes,
  )
  const incUpd = await updateInc(
    { params: { id: incOk.body.props.id }, body: { status: 'resolved' } },
    adminRes,
  )
  await store.create('uptimeWindows', {
    serviceId: s1.body.props.id,
    window: '24h',
    uptimePct: 99.9,
    totalChecks: 100,
    upChecks: 99,
    avgLatencyMs: 45,
  })
  const up = await getUp({ query: { serviceId: s1.body.props.id } })
  console.log(
    JSON.stringify({
      statuses: [
        denied.statusCode,
        badUrl.statusCode,
        credUrl.statusCode,
        s1.statusCode,
        incMiss.statusCode,
        incOk.statusCode,
        incUpd.statusCode,
      ],
      overalls: [st0.body.status, stDeg.body.status, stDown.body.status],
      incStatus: incUpd.body.props.status,
      uptimeCount: up.body.length,
    }),
  )
} else if (kind === 'thread') {
  const t1 = await thread.createThread('u1', {
    title: 'Support #1',
    resourceType: 'ticket',
    resourceId: 'tk1',
  })
  const m1 = await thread.addMessage(t1.id, 'u1', { body: 'First' })
  const m2 = await thread.addMessage(t1.id, 'u1', { body: 'Second' })
  const otherMsg = await thread.addMessage(t1.id, 'u2', { body: 'Forbidden' })
  const unread0 = await thread.getUnreadCount('u1')
  const markWrong = await thread.markRead(t1.id, 'u2', m1.id)
  const mark1 = await thread.markRead(t1.id, 'u1', m1.id)
  const unread1 = await thread.getUnreadCount('u1')
  await thread.markRead(t1.id, 'u1', m2.id)
  const unread2 = await thread.getUnreadCount('u1')
  const updMsg = await thread.updateMessage(m1.id, 'u1', { body: 'First edited' })
  await thread.updateThread(t1.id, 'u1', { closed: true })
  const closedMsg = await thread.addMessage(t1.id, 'u1', { body: 'Blocked' })
  console.log(
    JSON.stringify({
      otherMsg,
      unread: [unread0, unread1, unread2],
      markWrong,
      mark1,
      editedBody: updMsg.body,
      hasEditedAt: Boolean(updMsg.editedAt),
      closedMsg,
    }),
  )
} else if (kind === 'version-history') {
  const v1 = await versionHistory.createVersion({
    resourceType: 'doc',
    resourceId: 'd1',
    snapshot: { title: 'A', tags: ['x'], count: 1 },
    userId: 'u1',
  })
  const v2 = await versionHistory.createVersion({
    resourceType: 'doc',
    resourceId: 'd1',
    snapshot: { title: 'B', tags: ['x', 'y'], extra: true },
    userId: 'u2',
    reason: 'edit',
  })
  const diffRev = await versionHistory.diffVersions(v2.id, v1.id)
  const restored = await versionHistory.restoreVersion(v1.id, 'u1')
  const cnt = await versionHistory.getVersionCount('doc', 'd1')
  const primDiff = versionHistory.diffSnapshots('old', 'new')
  console.log(
    JSON.stringify({
      versions: [v1.version, v2.version, restored.version],
      v1Changes: v1.changes,
      v2Changes: v2.changes,
      diffFromVer: diffRev.from.version,
      diffToVer: diffRev.to.version,
      diffChanges: diffRev.changes,
      restoredReason: restored.reason,
      restoredSnapshot: restored.snapshot,
      cnt,
      primDiff,
    }),
  )
} else if (kind === 'workspace') {
  await store.create('users', { id: 'u2', email: 'bob@example.com' })
  await store.create('users', { id: 'u3', email: 'eve@example.com' })
  const ws1 = await workspace.createWorkspace('u1', { name: 'Acme Corp' })
  const ws2 = await workspace.createWorkspace('u1', { name: 'Acme Corp' })
  let slugTaken = ''
  try {
    await workspace.createWorkspace('u1', { name: 'Dup', slug: ws1.slug })
  } catch (e) {
    slugTaken = e.code
  }
  let lastOwner = ''
  try {
    await workspace.updateMemberRole(ws1.id, 'u1', 'admin', 'owner')
  } catch (e) {
    lastOwner = e.code
  }
  let higherRole = ''
  try {
    await workspace.inviteMember(ws1.id, 'bob@example.com', 'admin', 'owner')
  } catch (e) {
    higherRole = e.code
  }
  const inv = await workspace.inviteMember(ws1.id, 'bob@example.com', 'owner', 'admin')
  const invDup = await workspace.inviteMember(ws1.id, 'bob@example.com', 'owner', 'admin')
  let wrongEmail = ''
  try {
    await workspace.acceptInvite(inv.token, 'u3')
  } catch (e) {
    wrongEmail = e.code
  }
  const mem = await workspace.acceptInvite(inv.token, 'u2')
  let reuseInvite = ''
  try {
    await workspace.acceptInvite(inv.token, 'u2')
  } catch (e) {
    reuseInvite = e.code
  }
  const listU2 = await workspace.listWorkspacesForUser('u2')
  await workspace.deleteWorkspace(ws2.id)
  const ws2After = await workspace.getWorkspace(ws2.id)
  console.log(
    JSON.stringify({
      slugs: [ws1.slug, ws2.slug],
      slugTaken,
      lastOwner,
      higherRole,
      invSameId: inv.id === invDup.id,
      wrongEmail,
      memRole: mem.role,
      reuseInvite,
      u2Total: listU2.total,
      ws2After,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
