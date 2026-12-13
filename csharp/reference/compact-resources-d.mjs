import { text as readStdin } from 'node:stream/consumers'
import { setStore } from '@molecule/api-database'
import * as share from '@molecule/api-resource-share'
import * as subscriber from '@molecule/api-resource-subscriber'
import * as template from '@molecule/api-resource-template'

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
        const av = String(a[o.field] ?? '')
        const bv = String(b[o.field] ?? '')
        const cmp = av.localeCompare(bv)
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
      const row = { id: data.id ?? `id-${seq++}`, createdAt: now, updatedAt: now, ...data }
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

function makeReqRes({ params = {}, body = {}, session = undefined } = {}) {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    locals: session ? { session } : {},
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    },
    setHeader(k, v) {
      this.headers[k] = v
    },
  }
  return { req: { params, body, query: {}, headers: {} }, res }
}

setStore(createMemStore())

const kind = (process.argv[2] ?? (await readStdin(process.stdin))).trim()

if (kind === 'share') {
  const s1 = await share.grantShare({
    resourceType: 'doc',
    resourceId: 'd1',
    principalType: 'user',
    principalId: 'u1',
    role: 'viewer',
  })
  const s1Upd = await share.grantShare({
    resourceType: 'doc',
    resourceId: 'd1',
    principalType: 'user',
    principalId: 'u1',
    role: 'commenter',
  })
  await share.grantShare({
    resourceType: 'doc',
    resourceId: 'd1',
    principalType: 'team',
    principalId: 't1',
    role: 'editor',
  })
  await share.grantShare({
    resourceType: 'doc',
    resourceId: 'd1',
    principalType: 'public',
    principalId: '*',
    role: 'viewer',
  })
  await share.grantShare({
    resourceType: 'doc',
    resourceId: 'd1',
    principalType: 'user',
    principalId: 'uExp',
    role: 'owner',
    expiresAt: '2020-01-01T00:00:00.000Z',
  })
  const effU1 = await share.getEffectiveRole('doc', 'd1', 'u1', ['t1'])
  const effAnon = await share.getEffectiveRole('doc', 'd1', null, [])
  const effExp = await share.getEffectiveRole('doc', 'd1', 'uExp', [])
  const canEditU1 = await share.canAccess('doc', 'd1', 'editor', 'u1', ['t1'])
  const canOwnU1 = await share.canAccess('doc', 'd1', 'owner', 'u1', ['t1'])
  const link = await share.createShareLink({
    resourceType: 'doc',
    resourceId: 'd1',
    role: 'commenter',
  })
  const resolved1 = await share.resolveShareLink(link.slug)
  await share.revokeShareLink(link.id)
  const resolved2 = await share.resolveShareLink(link.slug)
  console.log(
    JSON.stringify({
      sameUpsertId: s1.id === s1Upd.id,
      updatedRole: s1Upd.role,
      effU1,
      effAnon,
      effExp,
      canEditU1,
      canOwnU1,
      slugLen: link.slug.length,
      resolvedBeforeRole: resolved1.role,
      resolvedAfter: resolved2,
    }),
  )
} else if (kind === 'subscriber') {
  const { req: badChanR, res: badChanS } = makeReqRes({
    body: { channel: 'pigeon', address: 'a@b.com' },
  })
  await subscriber.subscribe(badChanR, badChanS)
  const { req: badAddrR, res: badAddrS } = makeReqRes({
    body: { channel: 'email', address: 'not-an-email' },
  })
  await subscriber.subscribe(badAddrR, badAddrS)
  const { req: sub1R, res: sub1S } = makeReqRes({
    body: {
      channel: 'email',
      address: 'alice@example.com',
      topic: 'news',
      metadata: { src: 'web' },
    },
  })
  await subscriber.subscribe(sub1R, sub1S)
  const { req: dupR, res: dupS } = makeReqRes({
    body: { channel: 'email', address: 'alice@example.com', topic: 'news' },
  })
  await subscriber.subscribe(dupR, dupS)
  const { req: conf1R, res: conf1S } = makeReqRes({ params: { token: sub1S.body.confirmToken } })
  await subscriber.confirm(conf1R, conf1S)
  const { req: conf2R, res: conf2S } = makeReqRes({ params: { token: sub1S.body.confirmToken } })
  await subscriber.confirm(conf2R, conf2S)
  const { req: unsubR, res: unsubS } = makeReqRes({
    params: { token: sub1S.body.unsubscribeToken },
  })
  await subscriber.unsubscribe(unsubR, unsubS)
  const { req: confAfterR, res: confAfterS } = makeReqRes({
    params: { token: sub1S.body.confirmToken },
  })
  await subscriber.confirm(confAfterR, confAfterS)
  console.log(
    JSON.stringify({
      statuses: [
        badChanS.statusCode,
        badAddrS.statusCode,
        sub1S.statusCode,
        dupS.statusCode,
        conf1S.statusCode,
        conf2S.statusCode,
        unsubS.statusCode,
        confAfterS.statusCode,
      ],
      keys: [
        badChanS.body.errorKey,
        badAddrS.body.errorKey,
        dupS.body.errorKey,
        confAfterS.body.errorKey,
      ],
      publicHasTokens:
        'confirmToken' in sub1S.body.subscriber || 'unsubscribeToken' in sub1S.body.subscriber,
      confirmedStatus: conf1S.body.status,
      unsubStatus: unsubS.body.status,
      validSms: subscriber.isValidAddress('sms', '+15551234567'),
      validWebhook: subscriber.isValidAddress('webhook', 'https://hooks.example.com/a'),
    }),
  )
} else if (kind === 'template') {
  const t1 = await template.createTemplate({
    resourceType: 'doc',
    slug: 'welcome-email',
    name: 'Welcome',
    snapshot: {
      subject: 'Hello {{name}}',
      lines: ['Welcome to {{org}}', 'Role: {{role}}'],
      count: 3,
    },
    variables: [
      { name: 'org', defaultValue: 'Acme' },
      { name: 'name', required: true },
      { name: 'secret', required: true },
    ],
    tags: ['onboarding'],
    isPublic: true,
    createdBy: 'u1',
  })
  const t2 = await template.createTemplate({
    resourceType: 'doc',
    slug: 'private-note',
    name: 'Private',
    snapshot: { body: '{{note}}' },
    tags: ['internal'],
    isPublic: false,
    createdBy: 'u1',
  })
  let conflictCode = ''
  try {
    await template.createTemplate({
      resourceType: 'doc',
      slug: 'welcome-email',
      name: 'Dup',
      snapshot: {},
    })
  } catch (e) {
    conflictCode = e.code
  }
  const inst = await template.instantiateById(t1.id, { name: 'Alice', role: null })
  const upd = await template.updateTemplate(t1.id, { name: 'Welcome v2' })
  const listU1 = await template.listTemplates({ viewerId: 'u1' })
  const listU2 = await template.listTemplates({ viewerId: 'u2', createdBy: 'u1' })
  const listTag = await template.listTemplates({ viewerId: 'u1', tags: ['internal'] })
  const delOk = await template.deleteTemplate(t2.id)
  console.log(
    JSON.stringify({
      conflictCode,
      inst,
      versionAfterUpd: upd.version,
      totals: [listU1.total, listU2.total, listTag.total],
      delOk,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
