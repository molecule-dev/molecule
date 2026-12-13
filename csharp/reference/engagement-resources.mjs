import { text as readStdin } from 'node:stream/consumers'
import { setStore } from '@molecule/api-database'
import * as reputation from '@molecule/api-reputation'
import * as streak from '@molecule/api-streak'
import * as trash from '@molecule/api-trash'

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
    async findById(table, id) {
      const r = rows(table).find((item) => item.id === id || item.userId === id)
      return r ? clone(r) : null
    },
    async findOne(table, where) {
      const r = rows(table).find((item) => matchWhere(item, where))
      return r ? clone(r) : null
    },
    async findMany(table, options = {}) {
      let list = rows(table).filter((item) => matchWhere(item, options.where))
      if (options.orderBy?.length) {
        const [{ field, direction }] = options.orderBy
        list = [...list].sort((a, b) => {
          const av = String(a[field] ?? '')
          const bv = String(b[field] ?? '')
          return direction === 'desc'
            ? bv > av
              ? 1
              : bv < av
                ? -1
                : 0
            : av > bv
              ? 1
              : av < bv
                ? -1
                : 0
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
      const row = {
        id: data.id ?? `${table}-${seq}`,
        trashedAt: now,
        createdAt: now,
        updatedAt: now,
        ...clone(data),
      }
      rows(table).push(row)
      return { data: clone(row), affected: 1 }
    },
    async updateById(table, id, data) {
      const r = rows(table).find((item) => item.id === id || item.userId === id)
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
      const idx = list.findIndex((item) => item.id === id || item.userId === id)
      if (idx === -1) return { data: null, affected: 0 }
      list.splice(idx, 1)
      return { data: null, affected: 1 }
    },
    async deleteMany(table, where) {
      const list = rows(table)
      let affected = 0
      for (let i = list.length - 1; i >= 0; i--) {
        if (matchWhere(list[i], where)) {
          list.splice(i, 1)
          affected++
        }
      }
      return { data: null, affected }
    },
  }
}

function makeRes(locals = {}) {
  const out = { status: 200, body: null, locals }
  return {
    locals: out.locals,
    status(code) {
      out.status = code
      return this
    },
    json(payload) {
      out.body = payload
      return this
    },
    result: out,
  }
}

setStore(createMemoryStore())

if (kind === 'reputation') {
  const levels = [-50, 0, 99, 100, 500, 1000, 5000, 9999].map((s) => reputation.computeLevel(s))
  const empty = await reputation.getScore('u1')
  const s1 = await reputation.recordEvent('u1', 'post', 120, {
    sourceId: 'p1',
    metadata: { topic: 'ai' },
  })
  const s2 = await reputation.recordEvent('u1', 'vote', 400, { sourceId: 'v1' })
  const events = await reputation.getEvents('u1', 10)
  const b1 = await reputation.awardBadge('u1', 'first-post')
  const b1Dup = await reputation.awardBadge('u1', 'first-post')
  const b2 = await reputation.awardBadge('u1', 'helper')
  const badgesBefore = await reputation.listBadges('u1')
  const revoked = await reputation.revokeBadge('u1', 'helper')
  const revokedAgain = await reputation.revokeBadge('u1', 'helper')

  const missingReq = makeRes()
  await reputation.getReputation({ params: {}, query: {}, body: {} }, missingReq)
  const okScore = makeRes()
  await reputation.getReputation({ params: { id: 'u1' }, query: {}, body: {} }, okScore)
  const okBadges = makeRes()
  await reputation.getBadges({ params: { id: 'u1' }, query: {}, body: {} }, okBadges)

  console.log(
    JSON.stringify({
      levels,
      emptyScore: empty.score,
      emptyLevel: empty.level,
      s1: { score: s1.score, level: s1.level },
      s2: { score: s2.score, level: s2.level },
      eventCount: events.length,
      eventKinds: events.map((e) => e.kind),
      badgeIdempotent: b1.id === b1Dup.id,
      badgesBeforeCount: badgesBefore.length,
      revoked,
      revokedAgain,
      missingStatus: missingReq.result.status,
      missingErrorKey: missingReq.result.body.errorKey,
      okScoreStatus: okScore.result.status,
      okScoreValue: okScore.result.body.score,
      okBadgesStatus: okBadges.result.status,
      okBadgesCount: okBadges.result.body.length,
    }),
  )
} else if (kind === 'streak') {
  const cfg = { activity_kind: 'daily', reset_after_hours: 24, freezes_per_period: 1 }
  const t0 = new Date('2026-01-01T10:00:00.000Z')
  const tSame = new Date('2026-01-01T18:00:00.000Z')
  const tNext = new Date('2026-01-02T12:00:00.000Z')
  const tGap1 = new Date('2026-01-04T15:00:00.000Z')
  const tGap2 = new Date('2026-01-07T15:00:00.000Z')

  const r1 = await streak.recordActivity('u1', cfg, t0)
  const rSame = await streak.recordActivity('u1', cfg, tSame)
  const rNext = await streak.recordActivity('u1', cfg, tNext)
  const rFreezeGap = await streak.recordActivity('u1', cfg, tGap1)
  const rReset = await streak.recordActivity('u1', cfg, tGap2)
  const manualFreeze1 = await streak.consumeFreeze('u1', cfg)
  const manualFreeze2 = await streak.consumeFreeze('u1', cfg)
  const staleBefore = await streak.auditStreak('u1', cfg, new Date('2026-01-08T10:00:00.000Z'))
  const staleAfter = await streak.auditStreak('u1', cfg, new Date('2026-01-10T10:00:00.000Z'))
  const afterAudit = await streak.getStreak('u1', 'daily')

  streak.setStreakConfigResolver(async ({ activityKind }) => ({
    reset_after_hours: activityKind === 'weekly' ? 168 : 24,
    freezes_per_period: 2,
  }))
  const resolved = await streak.resolveStreakConfig({ activityKind: 'weekly', userId: 'u1' })
  streak.clearStreakConfigResolver()

  const unauth = makeRes({})
  await streak.record({ params: { activityKind: 'daily' }, query: {}, body: {} }, unauth)
  const authedRead = makeRes({ session: { userId: 'u1' } })
  await streak.read({ params: { activityKind: 'daily' }, query: {}, body: {} }, authedRead)

  console.log(
    JSON.stringify({
      r1: {
        cur: r1.state.current_streak,
        longest: r1.state.longest_streak,
        reset: r1.reset,
        freeze: r1.freezeConsumed,
      },
      rSame: { cur: rSame.state.current_streak, longest: rSame.state.longest_streak },
      rNext: { cur: rNext.state.current_streak, longest: rNext.state.longest_streak },
      rFreezeGap: {
        cur: rFreezeGap.state.current_streak,
        longest: rFreezeGap.state.longest_streak,
        freeze: rFreezeGap.freezeConsumed,
        used: rFreezeGap.state.freezes_used,
      },
      rReset: {
        cur: rReset.state.current_streak,
        longest: rReset.state.longest_streak,
        reset: rReset.reset,
        used: rReset.state.freezes_used,
      },
      manualFreeze1: { ok: manualFreeze1.freezeConsumed, used: manualFreeze1.state.freezes_used },
      manualFreeze2: { ok: manualFreeze2.freezeConsumed, used: manualFreeze2.state.freezes_used },
      staleBefore,
      staleAfter,
      afterAuditCurrent: afterAudit.current_streak,
      resolved,
      unauthStatus: unauth.result.status,
      unauthErrorKey: unauth.result.body.errorKey,
      authedReadStatus: authedRead.result.status,
    }),
  )
} else if (kind === 'trash') {
  const t1 = await trash.trashItem({
    resourceType: 'note',
    resourceId: 'n1',
    userId: 'u1',
    snapshot: { title: 'Hello' },
    reason: 'cleanup',
    ttlMs: 10_000,
  })
  const t2 = await trash.trashItem({
    resourceType: 'note',
    resourceId: 'n2',
    userId: 'u2',
    snapshot: { title: 'Secret' },
  })

  const nonOwnerRead = makeRes({ session: { userId: 'u1' } })
  await trash.read({ params: { trashId: t2.id }, query: {}, body: {} }, nonOwnerRead)

  const adminRes = makeRes({ session: { userId: 'admin-1', permissions: ['trash:manage'] } })
  trash.trashAdmin()({}, adminRes, () => {})
  const adminFlag = adminRes.locals.trashAdmin === true
  await trash.read({ params: { trashId: t2.id }, query: {}, body: {} }, adminRes)

  const noCallbackRestore = makeRes({ session: { userId: 'u1' } })
  await trash.restore({ params: { trashId: t1.id }, query: {}, body: {} }, noCallbackRestore)

  let restoredSnapshot = null
  trash.registerRestoreCallback('note', async (snap) => {
    restoredSnapshot = snap
  })
  const okRestore = makeRes({ session: { userId: 'u1' } })
  await trash.restore({ params: { trashId: t1.id }, query: {}, body: {} }, okRestore)
  const conflictRestore = makeRes({ session: { userId: 'u1' } })
  await trash.restore({ params: { trashId: t1.id }, query: {}, body: {} }, conflictRestore)
  trash.clearRestoreCallbacks()

  const listU1 = makeRes({ session: { userId: 'u1' } })
  await trash.list({ params: {}, query: { userId: 'u2' }, body: {} }, listU1)

  const countU2 = makeRes({ session: { userId: 'u2' } })
  await trash.trashCount({ params: {}, query: {}, body: {} }, countU2)

  const purgeU2 = makeRes({ session: { userId: 'u2' } })
  await trash.purge({ params: { trashId: t2.id }, query: {}, body: {} }, purgeU2)

  const expiredRow = await trash.trashItem({
    resourceType: 'doc',
    resourceId: 'd1',
    userId: 'u1',
    snapshot: { ok: true },
    ttlMs: 1,
  })
  const purgedExpired = await trash.purgeExpired(new Date(Date.now() + 60_000))
  const hardDeleted = await trash.purgeItemHard(expiredRow.id)

  console.log(
    JSON.stringify({
      nonOwnerStatus: nonOwnerRead.result.status,
      nonOwnerErrorKey: nonOwnerRead.result.body.errorKey,
      adminFlag,
      adminReadStatus: adminRes.result.status,
      noCallbackStatus: noCallbackRestore.result.status,
      noCallbackErrorKey: noCallbackRestore.result.body.errorKey,
      okRestoreStatus: okRestore.result.status,
      restoredSnapshot,
      conflictStatus: conflictRestore.result.status,
      conflictErrorKey: conflictRestore.result.body.errorKey,
      listU1ActiveTotal: listU1.result.body.total,
      countU2Total: countU2.result.body.total,
      purgeU2Status: purgeU2.result.status,
      purgedExpired,
      hardDeleted,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
