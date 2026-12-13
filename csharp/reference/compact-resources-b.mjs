import { text as readStdin } from 'node:stream/consumers'
import { setStore } from '@molecule/api-database'
import * as firmware from '@molecule/api-resource-firmware'
import * as forumThread from '@molecule/api-resource-forum-thread'
import * as invoice from '@molecule/api-resource-invoice'
import * as journalEntry from '@molecule/api-resource-journal-entry'
import * as medication from '@molecule/api-resource-medication'
import * as wikiPage from '@molecule/api-resource-wiki-page'

const kind = process.argv[2] ?? (await readStdin(process.stdin)).trim()

function createMemoryStore() {
  const tables = new Map()
  let seq = 0

  function rows(table) {
    if (!tables.has(table)) tables.set(table, [])
    return tables.get(table)
  }

  function matchWhere(row, where = []) {
    return where.every((cond) => {
      const val = row[cond.field]
      switch (cond.operator) {
        case '=':
          return val === cond.value
        case '!=':
          return val !== cond.value
        case '>=':
          return val !== null && val !== undefined && String(val) >= String(cond.value)
        case '<':
          return val !== null && val !== undefined && String(val) < String(cond.value)
        case '<=':
          return val !== null && val !== undefined && String(val) <= String(cond.value)
        case 'is_null':
          return val === null || val === undefined
        case 'is_not_null':
          return val !== null && val !== undefined
        default:
          return false
      }
    })
  }

  function clone(v) {
    if (v instanceof Date) return v.toISOString()
    if (Array.isArray(v)) return v.map(clone)
    if (v && typeof v === 'object') {
      const out = {}
      for (const [k, val] of Object.entries(v)) out[k] = clone(val)
      return out
    }
    return v
  }

  return {
    rows,
    async findById(table, id) {
      const r = rows(table).find((item) => item.id === id)
      return r ? clone(r) : null
    },
    async findOne(table, where) {
      const r = rows(table).find((item) => matchWhere(item, where))
      return r ? clone(r) : null
    },
    async findMany(table, options = {}) {
      let list = rows(table).filter((item) => matchWhere(item, options.where))
      if (options.orderBy?.length) {
        list = [...list].sort((a, b) => {
          for (const { field, direction } of options.orderBy) {
            const av = a[field] ?? ''
            const bv = b[field] ?? ''
            if (av !== bv) {
              const cmp =
                typeof av === 'number' && typeof bv === 'number'
                  ? av - bv
                  : String(av).localeCompare(String(bv))
              return direction === 'desc' ? -cmp : cmp
            }
          }
          return 0
        })
      }
      const offset = options.offset ?? 0
      const limit = options.limit ?? list.length
      return list.slice(offset, offset + limit).map(clone)
    },
    async count(table, where = []) {
      return rows(table).filter((item) => matchWhere(item, where)).length
    },
    async create(table, data) {
      const now = new Date(1700000000000 + ++seq * 1000).toISOString()
      const uuid = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
      const row = {
        id: data.id ?? uuid,
        created_at: now,
        updated_at: now,
        ...clone(data),
      }
      rows(table).push(row)
      return { data: clone(row), affected: 1 }
    },
    async updateById(table, id, data) {
      const r = rows(table).find((item) => item.id === id)
      if (!r) return { data: null, affected: 0 }
      Object.assign(r, clone(data))
      return { data: clone(r), affected: 1 }
    },
    async updateMany(table, where, data) {
      let affected = 0
      for (const r of rows(table)) {
        if (matchWhere(r, where)) {
          Object.assign(r, clone(data))
          affected++
        }
      }
      return { data: null, affected }
    },
    async deleteById(table, id) {
      const list = rows(table)
      const idx = list.findIndex((item) => item.id === id)
      if (idx === -1) return { data: null, affected: 0 }
      list.splice(idx, 1)
      return { data: null, affected: 1 }
    },
  }
}

const store = createMemoryStore()
setStore(store)

if (kind === 'firmware') {
  const dev1 = '11111111-1111-4111-8111-111111111111'
  const dev2 = '22222222-2222-4222-8222-222222222222'
  await store.create('iot_devices', { id: dev1, owner_id: 'u1', firmware_version: '0.9.0' })
  await store.create('iot_devices', { id: dev2, owner_id: 'u2', firmware_version: '0.9.0' })

  const fw = await firmware.createFirmwareForOwner('u1', {
    version: '1.2.0',
    device_type: 'sensor',
    file_size: 4096,
  })
  const draftRollout = await firmware.createRolloutForOwner('u1', {
    firmware_id: fw.id,
    device_ids: [dev1],
  })
  const published = await firmware.publishFirmwareForOwner('u1', fw.id)
  const noTargets = await firmware.createRolloutForOwner('u1', {
    firmware_id: fw.id,
    device_ids: [dev2],
  })
  const okRollout = await firmware.createRolloutForOwner('u1', {
    firmware_id: fw.id,
    device_ids: [dev1, dev2],
  })
  const reportRes = await firmware.recordRolloutDeviceStatus({
    rolloutId: okRollout.rollout.id,
    deviceId: dev1,
    ownerId: 'u1',
    status: 'completed',
  })
  const rollouts = await firmware.listRolloutsForOwner('u1', { firmware_id: fw.id })
  const updatedDevice = await store.findById('iot_devices', dev1)

  console.log(
    JSON.stringify({
      initialStatus: fw.status,
      draftRolloutReason: draftRollout.reason,
      publishedStatus: published.status,
      noTargetsReason: noTargets.reason,
      okRolloutTargets: okRollout.targets,
      reportOk: reportRes.ok,
      finalRolloutStatus: rollouts[0].status,
      finalRolloutProgress: rollouts[0].progress_percent,
      deviceVersionAfter: updatedDevice.firmware_version,
    }),
  )
} else if (kind === 'forum-thread') {
  const t = await forumThread.createThread('u1', { title: 'Hello World!', body: 'First post' })
  const nonModPin = await forumThread.updateThread(t.id, 'u1', false, { is_pinned: true })
  const modPin = await forumThread.updateThread(t.id, 'mod1', true, { is_pinned: true })
  await forumThread.incrementViewCount(t.id)
  const afterView = await forumThread.getThread(t.id)
  const r1 = await forumThread.createReply(t.id, 'u2', { body: 'Great!' })
  const v1 = await forumThread.castVote('u2', 'thread', t.id, 1)
  const v2 = await forumThread.castVote('u2', 'thread', t.id, -1)
  const v3 = await forumThread.castVote('u2', 'thread', t.id, -1)
  const softDel = await forumThread.deleteReply(r1.id, 'u2', false)
  const replies = await forumThread.listReplies(t.id)
  await forumThread.updateThread(t.id, 'mod1', true, { status: 'locked' })
  const replyOnLocked = await forumThread.createReply(t.id, 'u2', { body: 'blocked' })
  console.log(
    JSON.stringify({
      slug: t.slug,
      nonModPin,
      modPinned: modPin.is_pinned,
      viewCount: afterView.view_count,
      votes: [v1.score, v2.score, v3.score],
      softDel,
      replyDeletedBody: replies[0].body,
      replyOnLocked,
    }),
  )
} else if (kind === 'invoice') {
  const totals = invoice.computeTotals(
    [
      { description: 'Design', quantity: 2.5, unit_price: 100.33 },
      { description: 'Hosting', quantity: 1, unit_price: 19.99 },
    ],
    8.25,
  )
  const inv = await invoice.createInvoiceForUser('u1', {
    client_id: 'c1',
    items: [{ description: 'Consulting', quantity: 2, unit_price: 50 }],
    tax_rate: 10,
    due_date: '2026-06-30',
  })
  const partial = await invoice.recordPayment(inv.id, 'u1', 40)
  const paid = await invoice.recordPayment(inv.id, 'u1', 70)
  let badDueErr = ''
  try {
    await invoice.createInvoiceForUser('u1', {
      client_id: 'c1',
      items: [{ description: 'x', quantity: 1, unit_price: 1 }],
      due_date: '2026-02-31',
    })
  } catch (e) {
    badDueErr = e.message
  }
  let badPayErr = ''
  try {
    await invoice.recordPayment(inv.id, 'u1', 0)
  } catch (e) {
    badPayErr = e.message
  }
  console.log(
    JSON.stringify({
      totals,
      numberPrefix: inv.number.startsWith('INV-'),
      invTotal: inv.total,
      partialStatus: partial.status,
      partialPaid: partial.amount_paid,
      paidStatus: paid.status,
      paidAmount: paid.amount_paid,
      badDueErr,
      badPayErr,
    }),
  )
} else if (kind === 'journal-entry') {
  const today = new Date().toISOString()
  const yesterday = new Date(Date.now() - 86400000).toISOString()
  const e1 = await journalEntry.createEntryForOwner('u1', {
    title: 'Morning',
    body: 'Felt energized and wrote some code today',
    mood: 'radiant',
    tags: ['work', 'coding'],
    written_at: today,
  })
  await journalEntry.createEntryForOwner('u1', {
    title: 'Yesterday',
    body: 'Quiet day',
    mood: 'good',
    written_at: yesterday,
  })
  const streakDays = await journalEntry.computeStreak('u1')
  const csv = journalEntry.formatExport(
    [
      {
        id: '1',
        date: '2026-01-01T00:00:00.000Z',
        title: 'Hi, "World"',
        mood: 'radiant',
        tags: ['a', 'b'],
        word_count: 2,
        body: 'line1\nline2',
      },
    ],
    'csv',
  )
  console.log(
    JSON.stringify({
      e1Mood: e1.mood,
      e1Words: e1.word_count,
      e1Tags: e1.tags,
      streakDays,
      csvContentType: csv.contentType,
      csvBody: csv.body,
      levels: [0, 1, 2, 3, 4, 5, 9].map(journalEntry.levelByScore),
      normScores: [null, 1, 3, 5].map(journalEntry.normalizeScore),
    }),
  )
} else if (kind === 'medication') {
  const m1 = await medication.createMedicationForOwner('u1', {
    name: 'Vitamin D',
    dosage: '2000',
    unit: 'IU',
  })
  const m2 = await medication.createMedicationForOwner('u1', {
    name: 'Old Med',
    dosage: '10',
    unit: 'mg',
  })
  await medication.updateMedicationForOwner(m2.id, 'u1', { is_active: false })
  const active = await medication.listMedicationsForOwner('u1')
  const all = await medication.listMedicationsForOwner('u1', { include_inactive: true })
  await medication.logDose(m1.id, 'u1', { taken_at: '2026-03-01T08:00:00.000Z', status: 'taken' })
  await medication.logDose(m1.id, 'u1', { taken_at: '2026-03-02T08:00:00.000Z', status: 'taken' })
  await medication.logDose(m1.id, 'u1', { taken_at: '2026-03-03T08:00:00.000Z', status: 'skipped' })
  const adh = await medication.adherenceRate(
    'u1',
    '2026-03-01T00:00:00.000Z',
    '2026-03-04T00:00:00.000Z',
  )
  const logs = await medication.listLogs(m1.id, 'u1')
  console.log(
    JSON.stringify({
      activeCount: active.length,
      allCount: all.length,
      adh,
      logsCount: logs.length,
    }),
  )
} else if (kind === 'wiki-page') {
  await store.create('wiki_spaces', { id: 'sp1', owner_id: 'u1', is_public: false })
  await store.create('wiki_spaces', { id: 'sp2', owner_id: 'u2', is_public: true })
  const accPrivateOwner = await wikiPage.getAccessibleSpace('sp1', 'u1')
  const accPrivateOther = await wikiPage.getAccessibleSpace('sp1', 'u2')
  const accPublicOther = await wikiPage.getAccessibleSpace('sp2', 'u1')

  const root = await wikiPage.createPage({
    space_id: 'sp1',
    slug: 'home',
    title: 'Home',
    body: 'Welcome',
  })
  const child = await wikiPage.createPage({
    space_id: 'sp1',
    parent_id: root.id,
    slug: 'guide',
    title: 'Guide',
  })
  const grand = await wikiPage.createPage({
    space_id: 'sp1',
    parent_id: child.id,
    slug: 'faq',
    title: 'FAQ',
  })
  const crumbs = await wikiPage.getBreadcrumbs(grand.id)

  let dupSlugErr = ''
  try {
    await wikiPage.createPage({ space_id: 'sp1', slug: 'home', title: 'Dup' })
  } catch (e) {
    dupSlugErr = e.message
  }
  let cycleErr = ''
  try {
    await wikiPage.updatePage(root.id, { parent_id: grand.id })
  } catch (e) {
    cycleErr = e.message
  }
  await wikiPage.deletePage(child.id)
  const countAfterSubtreeDelete = await wikiPage.countPagesInSpace('sp1')
  console.log(
    JSON.stringify({
      accPrivateOwner: Boolean(accPrivateOwner),
      accPrivateOther: Boolean(accPrivateOther),
      accPublicOther: Boolean(accPublicOther),
      crumbSlugs: crumbs.map((c) => c.slug),
      dupSlugErr,
      cycleErr,
      countAfterSubtreeDelete,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
