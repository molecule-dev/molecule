import { text as readStdin } from 'node:stream/consumers'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import * as article from '@molecule/api-resource-article'
import * as booking from '@molecule/api-resource-booking'
import * as cart from '@molecule/api-resource-cart'
import * as grade from '@molecule/api-resource-grade'
import * as inventory from '@molecule/api-resource-inventory'
import * as message from '@molecule/api-resource-message'
import * as order from '@molecule/api-resource-order'
import * as property from '@molecule/api-resource-property'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

function createMemStore() {
  const tables = new Map()
  const missingTables = new Set()
  let seq = 0
  let tick = 1_700_000_000_000
  const rowsOf = (t) => {
    if (!tables.has(t)) tables.set(t, [])
    return tables.get(t)
  }
  const assertTable = (t) => {
    if (missingTables.has(t)) {
      throw new Error(`no such table: ${t}`)
    }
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
      case '>=':
        return String(v ?? '') >= String(cond.value ?? '')
      case '<':
        return String(v ?? '') < String(cond.value ?? '')
      case '<=':
        return String(v ?? '') <= String(cond.value ?? '')
      case 'in':
        return Array.isArray(cond.value) && cond.value.includes(v)
      case 'ilike':
        return String(v ?? '')
          .toLowerCase()
          .includes(String(cond.value ?? '').toLowerCase())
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
        if (av === null || av === undefined) return o.direction === 'desc' ? 1 : -1
        if (bv === null || bv === undefined) return o.direction === 'desc' ? -1 : 1
        let cmp = 0
        if (typeof av === 'boolean' && typeof bv === 'boolean') {
          cmp = av === bv ? 0 : av ? 1 : -1
        } else if (typeof av === 'number' && typeof bv === 'number') {
          cmp = av < bv ? -1 : av > bv ? 1 : 0
        } else {
          const as = String(av)
          const bs = String(bv)
          cmp = as < bs ? -1 : as > bs ? 1 : 0
        }
        if (cmp !== 0) return o.direction === 'desc' ? -cmp : cmp
      }
      return 0
    })
  }
  return {
    tables,
    missingTables,
    async findById(t, id) {
      assertTable(t)
      const r = rowsOf(t).find((x) => x.id === id)
      return r ? { ...r } : null
    },
    async findOne(t, where = []) {
      assertTable(t)
      const r = filter(t, where)[0]
      return r ? { ...r } : null
    },
    async findMany(t, opts = {}) {
      assertTable(t)
      let rows = filter(t, opts.where ?? [])
      rows = applyOrder(rows, opts.orderBy ?? [])
      const off = opts.offset ?? 0
      const lim = opts.limit ?? rows.length
      return rows.slice(off, off + lim).map((r) => ({ ...r }))
    },
    async count(t, where = []) {
      assertTable(t)
      return filter(t, where).length
    },
    async create(t, data) {
      assertTable(t)
      seq += 1
      const now = new Date((tick += 1000)).toISOString()
      const id = data.id ?? `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
      const row = { id, createdAt: now, updatedAt: now, ...data }
      rowsOf(t).push(row)
      return { data: { ...row }, affected: 1 }
    },
    async updateById(t, id, data) {
      assertTable(t)
      const r = rowsOf(t).find((x) => x.id === id)
      if (!r) return { data: null, affected: 0 }
      Object.assign(r, data)
      return { data: { ...r }, affected: 1 }
    },
    async updateMany(t, where, data) {
      assertTable(t)
      const matched = filter(t, where)
      for (const r of matched) Object.assign(r, data)
      return { affected: matched.length }
    },
    async deleteById(t, id) {
      assertTable(t)
      const rows = rowsOf(t)
      const idx = rows.findIndex((x) => x.id === id)
      if (idx < 0) return { affected: 0 }
      rows.splice(idx, 1)
      return { affected: 1 }
    },
    async deleteMany(t, where) {
      assertTable(t)
      const rows = rowsOf(t)
      const before = rows.length
      const keep = rows.filter((r) => !where.every((c) => matchCond(r, c)))
      tables.set(t, keep)
      return { affected: before - keep.length }
    },
  }
}

function makeReqRes({ params = {}, query = {}, body = {}, session = undefined } = {}) {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    locals: session ? { session } : {},
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      this.ended = true
      return this
    },
    set(h) {
      Object.assign(this.headers, h)
      return this
    },
    setHeader(k, v) {
      this.headers[k] = v
    },
    end() {
      this.ended = true
      return this
    },
  }
  const req = { params, query, body, headers: {} }
  return { req, res }
}

const store = createMemStore()
setStore(store)

const kind = (process.argv[2] ?? (await readStdin(process.stdin))).trim()

if (kind === 'article') {
  const a1 = await article.createArticle('u1', {
    title: 'Hello World',
    description: 'Intro post',
    body: 'Body text about Molecule.',
    tagList: ['csharp', 'api', 'csharp'],
    metadata: { coverImageUrl: 'https://example.com/a.png' },
  })
  const a2 = await article.createArticle('u1', { title: 'Hello World', body: 'Second body' })
  const aFeed = await article.createArticle('u1', { title: 'Feed', body: 'Reserved word test' })
  const aFallback = await article.createArticle('u1', { title: '!!!', body: 'Fallback slug test' })
  const draft = await article.createArticle('u1', {
    title: 'Secret Draft',
    body: 'Unpublished notes',
    tagList: ['draft-only', 'api'],
    status: 'draft',
  })
  const hiddenDraft = await article.createArticle('u1', {
    title: 'Always Draft',
    body: 'Stays draft',
    tagList: ['hidden-tag'],
    status: 'draft',
  })

  const draftReadAnon = await article.getArticleBySlug(draft.slug, null)
  const draftReadOther = await article.getArticleBySlug(draft.slug, 'u2')
  const draftReadOwner = await article.getArticleBySlug(draft.slug, 'u1')

  const updDraftOther = await article.updateArticle(draft.slug, 'u2', { title: 'Hack' })
  const updPubOther = await article.updateArticle(a1.slug, 'u2', { title: 'Hack' })
  const delDraftOther = await article.deleteArticle(draft.slug, 'u2')
  const delPubOther = await article.deleteArticle(a1.slug, 'u2')

  const updKeep = await article.updateArticle(a1.slug, 'u1', {
    title: 'Hello Universe',
    preserveSlug: 'published',
  })
  const updDraftRename = await article.updateArticle(draft.slug, 'u1', {
    title: 'Renamed Draft',
    preserveSlug: 'published',
  })
  const updPublish = await article.updateArticle(updDraftRename.article.slug, 'u1', {
    status: 'published',
  })

  const favDraft = await article.setFavorite(hiddenDraft.slug, 'u1', true)
  const fav1 = await article.setFavorite(a1.slug, 'u2', true)
  const fav1Dup = await article.setFavorite(a1.slug, 'u2', true)
  const readAnonFav = await article.getArticleBySlug(a1.slug, null)
  const fav2 = await article.setFavorite(a1.slug, 'u1', true)
  const unfav1 = await article.setFavorite(a1.slug, 'u2', false)
  const unfav1Dup = await article.setFavorite(a1.slug, 'u2', false)

  const listTag = await article.listArticles({ tag: 'api' })
  const listFav = await article.listArticles({ favoritedBy: 'u1' })
  const listSearch = await article.listArticles({ q: 'UNIVERSE' })
  const listDraftAnon = await article.listArticles({ status: 'draft' })
  const listDraftOwner = await article.listArticles({ status: 'draft', viewerId: 'u1' })
  const listAllOwner = await article.listArticles({ status: 'all', viewerId: 'u1' })

  await store.create('follows', { followerId: 'u3', targetType: 'user', targetId: 'u1' })
  const feedU3 = await article.getFeed('u3')
  const feedU2 = await article.getFeed('u2')

  const tagsAll = await article.allTags()
  const tagsTop1 = await article.popularTags(1)

  const accPubRead = await article.checkArticleResourceAccess({
    resourceId: a1.id,
    action: 'read',
    viewerId: null,
  })
  const accPubCreate = await article.checkArticleResourceAccess({
    resourceId: a1.id,
    action: 'create',
    viewerId: null,
  })
  const accPubModOther = await article.checkArticleResourceAccess({
    resourceId: a1.id,
    action: 'moderate',
    viewerId: 'u2',
  })
  const accPubModOwner = await article.checkArticleResourceAccess({
    resourceId: a1.id,
    action: 'moderate',
    viewerId: 'u1',
  })
  const accDraftReadAnon = await article.checkArticleResourceAccess({
    resourceId: hiddenDraft.id,
    action: 'read',
    viewerId: null,
  })
  const accDraftReadOwner = await article.checkArticleResourceAccess({
    resourceId: hiddenDraft.id,
    action: 'read',
    viewerId: 'u1',
  })
  const accDraftCreate = await article.checkArticleResourceAccess({
    resourceId: hiddenDraft.id,
    action: 'create',
    viewerId: 'u1',
  })

  const { req: hUnauthR, res: hUnauthS } = makeReqRes({ body: { title: 'X', body: 'Y' } })
  await article.create(hUnauthR, hUnauthS)
  const { req: hBadR, res: hBadS } = makeReqRes({
    body: { title: '   ', body: 'Y' },
    session: { userId: 'u1' },
  })
  await article.create(hBadR, hBadS)
  const { req: hBadStatusR, res: hBadStatusS } = makeReqRes({ query: { status: 'bogus' } })
  await article.list(hBadStatusR, hBadStatusS)
  const { req: hDelR, res: hDelS } = makeReqRes({
    params: { slug: a2.slug },
    session: { userId: 'u1' },
  })
  await article.del(hDelR, hDelS)

  console.log(
    JSON.stringify({
      slugs: [a1.slug, a2.slug, aFeed.slug, aFallback.slug],
      a1Tags: a1.tagList,
      a1Cover: a1.metadata.coverImageUrl,
      draftVis: [
        draftReadAnon === null,
        draftReadOther === null,
        draftReadOwner.status,
        draftReadOwner.publishedAt,
      ],
      nonAuthorStatuses: [
        updDraftOther.status,
        updPubOther.status,
        delDraftOther.status,
        delPubOther.status,
      ],
      preservePublishedSlug: updKeep.article.slug,
      preservePublishedUpdatedMoved: updKeep.article.updatedAt > a1.updatedAt,
      draftRenamedSlug: updDraftRename.article.slug,
      publishedNowStatus: updPublish.article.status,
      publishedNowHasAt: updPublish.article.publishedAt !== null,
      favDraftNull: favDraft === null,
      favCounts: [
        fav1.favoritesCount,
        fav1Dup.favoritesCount,
        readAnonFav.favoritesCount,
        fav2.favoritesCount,
        unfav1.favoritesCount,
        unfav1Dup.favoritesCount,
      ],
      favFlags: [fav1.favorited, readAnonFav.favorited, unfav1.favorited],
      listTotals: [
        listTag.total,
        listFav.total,
        listSearch.total,
        listDraftAnon.total,
        listDraftOwner.total,
        listAllOwner.total,
      ],
      searchSlug: listSearch.data[0].slug,
      feeds: [feedU3.total, feedU2.total],
      tagsAll,
      tagsTop1,
      access: [
        accPubRead,
        accPubCreate,
        accPubModOther,
        accPubModOwner,
        accDraftReadAnon,
        accDraftReadOwner,
        accDraftCreate,
      ],
      handlerStatuses: [
        hUnauthS.statusCode,
        hBadS.statusCode,
        hBadStatusS.statusCode,
        hDelS.statusCode,
      ],
      handlerKeys: [hUnauthS.body.errorKey, hBadS.body.errorKey, hBadStatusS.body.errorKey],
    }),
  )
} else if (kind === 'booking') {
  const { req: r0, res: s0 } = makeReqRes({ body: {} })
  await booking.book(r0, s0)
  const { req: rBadDate, res: sBadDate } = makeReqRes({
    body: { resourceType: 'room', resourceId: 'r1', startTime: '2026-02-31', duration: 60 },
    session: { userId: 'u1' },
  })
  await booking.book(rBadDate, sBadDate)
  const { req: rBadDur, res: sBadDur } = makeReqRes({
    body: {
      resourceType: 'room',
      resourceId: 'r1',
      startTime: '2026-06-15T10:00:00.000Z',
      duration: 0,
    },
    session: { userId: 'u1' },
  })
  await booking.book(rBadDur, sBadDur)

  const { req: r1, res: s1 } = makeReqRes({
    body: {
      resourceType: 'room',
      resourceId: 'r1',
      startTime: '2026-06-15T10:00:00.000Z',
      duration: 60,
      notes: 'Team sync',
    },
    session: { userId: 'u1' },
  })
  await booking.book(r1, s1)
  const b1 = s1.body

  const { req: rOverlap, res: sOverlap } = makeReqRes({
    body: {
      resourceType: 'room',
      resourceId: 'r1',
      startTime: '2026-06-15T10:30:00.000Z',
      duration: 60,
    },
    session: { userId: 'u2' },
  })
  await booking.book(rOverlap, sOverlap)

  const { req: rAvBad, res: sAvBad } = makeReqRes({
    params: { resourceType: 'room', resourceId: 'r1' },
    query: { date: '2026-02-30' },
    session: { userId: 'u1' },
  })
  await booking.checkAvailability(rAvBad, sAvBad)
  const { req: rAv1, res: sAv1 } = makeReqRes({
    params: { resourceType: 'room', resourceId: 'r1' },
    query: { date: '2026-06-15' },
    session: { userId: 'u1' },
  })
  await booking.checkAvailability(rAv1, sAv1)

  const { req: rOtherGet, res: sOtherGet } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u2' },
  })
  await booking.getById(rOtherGet, sOtherGet)
  const { req: rCompEarly, res: sCompEarly } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u1' },
  })
  await booking.complete(rCompEarly, sCompEarly)

  const { req: rConf, res: sConf } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u1' },
  })
  await booking.confirm(rConf, sConf)
  const { req: rConf2, res: sConf2 } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u1' },
  })
  await booking.confirm(rConf2, sConf2)

  const { req: rResch, res: sResch } = makeReqRes({
    params: { id: b1.id },
    body: { startTime: '2026-06-15T12:00:00.000Z', duration: 90 },
    session: { userId: 'u1' },
  })
  await booking.reschedule(rResch, sResch)
  const { req: rAv2, res: sAv2 } = makeReqRes({
    params: { resourceType: 'room', resourceId: 'r1' },
    query: { date: '2026-06-15' },
    session: { userId: 'u1' },
  })
  await booking.checkAvailability(rAv2, sAv2)

  const { req: r2, res: s2 } = makeReqRes({
    body: {
      resourceType: 'room',
      resourceId: 'r1',
      startTime: '2026-06-15T10:00:00.000Z',
      duration: 60,
    },
    session: { userId: 'u1' },
  })
  await booking.book(r2, s2)
  const b2 = s2.body

  const { req: rReschConf, res: sReschConf } = makeReqRes({
    params: { id: b1.id },
    body: { startTime: '2026-06-15T10:00:00.000Z' },
    session: { userId: 'u1' },
  })
  await booking.reschedule(rReschConf, sReschConf)

  const { req: rComp, res: sComp } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u1' },
  })
  await booking.complete(rComp, sComp)
  const { req: rCancelDone, res: sCancelDone } = makeReqRes({
    params: { id: b1.id },
    session: { userId: 'u1' },
  })
  await booking.cancel(rCancelDone, sCancelDone)
  const { req: rReschDone, res: sReschDone } = makeReqRes({
    params: { id: b1.id },
    body: { startTime: '2026-06-15T15:00:00.000Z' },
    session: { userId: 'u1' },
  })
  await booking.reschedule(rReschDone, sReschDone)

  const { req: rCancel2, res: sCancel2 } = makeReqRes({
    params: { id: b2.id },
    body: { reason: 'Changed plans' },
    session: { userId: 'u1' },
  })
  await booking.cancel(rCancel2, sCancel2)

  const { req: rListAll, res: sListAll } = makeReqRes({ session: { userId: 'u1' } })
  await booking.getBookings(rListAll, sListAll)
  const { req: rListComp, res: sListComp } = makeReqRes({
    query: { status: 'completed' },
    session: { userId: 'u1' },
  })
  await booking.getBookings(rListComp, sListComp)
  const { req: rListU2, res: sListU2 } = makeReqRes({ session: { userId: 'u2' } })
  await booking.getBookings(rListU2, sListU2)

  console.log(
    JSON.stringify({
      statuses: [
        s0.statusCode,
        sBadDate.statusCode,
        sBadDur.statusCode,
        s1.statusCode,
        sOverlap.statusCode,
        sAvBad.statusCode,
        sOtherGet.statusCode,
        sCompEarly.statusCode,
        sConf.statusCode,
        sConf2.statusCode,
        sResch.statusCode,
        s2.statusCode,
        sReschConf.statusCode,
        sComp.statusCode,
        sCancelDone.statusCode,
        sReschDone.statusCode,
        sCancel2.statusCode,
      ],
      errorKeys: [
        s0.body.errorKey,
        sBadDate.body.errorKey,
        sBadDur.body.errorKey,
        sOverlap.body.errorKey,
        sAvBad.body.errorKey,
        sOtherGet.body.errorKey,
        sCompEarly.body.errorKey,
        sConf2.body.errorKey,
        sReschConf.body.errorKey,
        sCancelDone.body.errorKey,
        sReschDone.body.errorKey,
      ],
      b1EndTime: b1.endTime,
      reschedEndTime: sResch.body.endTime,
      avail1Count: sAv1.body.length,
      avail1At10And11: [sAv1.body[2].available, sAv1.body[3].available],
      avail2At10_12_13: [sAv2.body[2].available, sAv2.body[4].available, sAv2.body[5].available],
      cancelReason: sCancel2.body.metadata.cancellationReason,
      listTotals: [sListAll.body.total, sListComp.body.total, sListU2.body.total],
    }),
  )
} else if (kind === 'cart') {
  const { req: r0, res: s0 } = makeReqRes()
  await cart.getCart(r0, s0)
  const { req: rSum0, res: sSum0 } = makeReqRes({ session: { userId: 'u1' } })
  await cart.getCartSummary(rSum0, sSum0)

  const { req: rBad1, res: sBad1 } = makeReqRes({
    body: { productId: 'p1' },
    session: { userId: 'u1' },
  })
  await cart.addItem(rBad1, sBad1)
  const { req: rBadPrice, res: sBadPrice } = makeReqRes({
    body: { productId: 'p1', name: 'Mug', price: -1, quantity: 1 },
    session: { userId: 'u1' },
  })
  await cart.addItem(rBadPrice, sBadPrice)
  const { req: rBadQty, res: sBadQty } = makeReqRes({
    body: { productId: 'p1', name: 'Mug', price: 10, quantity: 0 },
    session: { userId: 'u1' },
  })
  await cart.addItem(rBadQty, sBadQty)

  const { req: rAdd1, res: sAdd1 } = makeReqRes({
    body: { productId: 'p1', name: 'Mug', price: 19.995, quantity: 2 },
    session: { userId: 'u1' },
  })
  await cart.addItem(rAdd1, sAdd1)
  const { req: rAdd1Merge, res: sAdd1Merge } = makeReqRes({
    body: { productId: 'p1', variantId: '', name: 'Mug', price: 19.995, quantity: 3 },
    session: { userId: 'u1' },
  })
  await cart.addItem(rAdd1Merge, sAdd1Merge)
  const { req: rAdd2, res: sAdd2 } = makeReqRes({
    body: { productId: 'p1', variantId: 'large', name: 'Mug Large', price: 12.34, quantity: 1 },
    session: { userId: 'u1' },
  })
  await cart.addItem(rAdd2, sAdd2)

  const item1Id = sAdd2.body.items[0].id
  const item2Id = sAdd2.body.items[1].id

  const { req: rUpdBad, res: sUpdBad } = makeReqRes({
    params: { itemId: item2Id },
    body: { quantity: 0 },
    session: { userId: 'u1' },
  })
  await cart.updateQuantity(rUpdBad, sUpdBad)
  const { req: rUpd2, res: sUpd2 } = makeReqRes({
    params: { itemId: item2Id },
    body: { quantity: 2 },
    session: { userId: 'u1' },
  })
  await cart.updateQuantity(rUpd2, sUpd2)

  const { req: rCrossNoCart, res: sCrossNoCart } = makeReqRes({
    params: { itemId: item1Id },
    body: { quantity: 9 },
    session: { userId: 'u2' },
  })
  await cart.updateQuantity(rCrossNoCart, sCrossNoCart)
  const { req: rU2Cart, res: sU2Cart } = makeReqRes({ session: { userId: 'u2' } })
  await cart.getCart(rU2Cart, sU2Cart)
  const { req: rCrossItem, res: sCrossItem } = makeReqRes({
    params: { itemId: item1Id },
    session: { userId: 'u2' },
  })
  await cart.removeItem(rCrossItem, sCrossItem)

  await store.create('coupons', { code: 'SAVE15', type: 'percentage', value: 15, active: true })
  await store.create('coupons', { code: 'FLAT500', type: 'fixed', value: 500, active: true })
  await store.create('coupons', { code: 'EXPIRED', type: 'fixed', value: 10, active: false })

  const { req: rCpnEmpty, res: sCpnEmpty } = makeReqRes({ body: {}, session: { userId: 'u1' } })
  await cart.applyCoupon(rCpnEmpty, sCpnEmpty)
  const { req: rCpnExp, res: sCpnExp } = makeReqRes({
    body: { code: 'EXPIRED' },
    session: { userId: 'u1' },
  })
  await cart.applyCoupon(rCpnExp, sCpnExp)
  const { req: rCpnPct, res: sCpnPct } = makeReqRes({
    body: { code: 'SAVE15' },
    session: { userId: 'u1' },
  })
  await cart.applyCoupon(rCpnPct, sCpnPct)
  const { req: rCpnClamp, res: sCpnClamp } = makeReqRes({
    body: { code: 'FLAT500' },
    session: { userId: 'u1' },
  })
  await cart.applyCoupon(rCpnClamp, sCpnClamp)

  const { req: rSum1, res: sSum1 } = makeReqRes({ session: { userId: 'u1' } })
  await cart.getCartSummary(rSum1, sSum1)

  const { req: rRemCpn, res: sRemCpn } = makeReqRes({ session: { userId: 'u1' } })
  await cart.removeCoupon(rRemCpn, sRemCpn)
  const { req: rRemItem, res: sRemItem } = makeReqRes({
    params: { itemId: item1Id },
    session: { userId: 'u1' },
  })
  await cart.removeItem(rRemItem, sRemItem)
  const { req: rClear, res: sClear } = makeReqRes({ session: { userId: 'u1' } })
  await cart.clearCart(rClear, sClear)
  const { req: rFinal, res: sFinal } = makeReqRes({ session: { userId: 'u1' } })
  await cart.getCart(rFinal, sFinal)

  console.log(
    JSON.stringify({
      statuses: [
        s0.statusCode,
        sBad1.statusCode,
        sBadPrice.statusCode,
        sBadQty.statusCode,
        sAdd1.statusCode,
        sAdd1Merge.statusCode,
        sAdd2.statusCode,
        sUpdBad.statusCode,
        sUpd2.statusCode,
        sCrossNoCart.statusCode,
        sCrossItem.statusCode,
        sCpnEmpty.statusCode,
        sCpnExp.statusCode,
        sCpnPct.statusCode,
        sCpnClamp.statusCode,
        sRemCpn.statusCode,
        sRemItem.statusCode,
        sClear.statusCode,
      ],
      errorKeys: [
        s0.body.errorKey,
        sBad1.body.errorKey,
        sBadPrice.body.errorKey,
        sBadQty.body.errorKey,
        sUpdBad.body.errorKey,
        sCrossNoCart.body.errorKey,
        sCrossItem.body.errorKey,
        sCpnEmpty.body.errorKey,
        sCpnExp.body.errorKey,
      ],
      summaryEmpty: sSum0.body,
      mergedQty: sAdd1Merge.body.items[0].quantity,
      roundedPrice: sAdd1.body.items[0].price,
      pctTotals: [
        sCpnPct.body.subtotal,
        sCpnPct.body.discount,
        sCpnPct.body.tax,
        sCpnPct.body.total,
      ],
      clampedTotals: [sCpnClamp.body.subtotal, sCpnClamp.body.discount, sCpnClamp.body.total],
      summaryFull: sSum1.body,
      afterRemoveCouponTotal: sRemCpn.body.total,
      afterRemoveItem: [sRemItem.body.items.length, sRemItem.body.subtotal, sRemItem.body.total],
      afterClear: [sFinal.body.items.length, sFinal.body.subtotal, sFinal.body.total],
    }),
  )
} else if (kind === 'grade') {
  const adminSess = { userId: 'inst1', isAdmin: true }
  const permSess = { userId: 'inst2', permissions: ['grade:manage'] }
  const s1Sess = { userId: 's1' }
  const s2Sess = { userId: 's2' }

  const { req: r0, res: s0 } = makeReqRes({ body: {} })
  await grade.create(r0, s0)
  const { req: rStuPost, res: sStuPost } = makeReqRes({ body: {}, session: s1Sess })
  await grade.create(rStuPost, sStuPost)
  const { req: rNoFk, res: sNoFk } = makeReqRes({
    body: { enrollmentId: 'e1' },
    session: adminSess,
  })
  await grade.create(rNoFk, sNoFk)
  const { req: rBadMax, res: sBadMax } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a1',
      userId: 's1',
      courseId: 'c1',
      scorePoints: 0,
      maxPoints: 0,
    },
    session: adminSess,
  })
  await grade.create(rBadMax, sBadMax)
  const { req: rOutRange, res: sOutRange } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a1',
      userId: 's1',
      courseId: 'c1',
      scorePoints: 105,
      maxPoints: 100,
    },
    session: adminSess,
  })
  await grade.create(rOutRange, sOutRange)

  const { req: rG1, res: sG1 } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a1',
      userId: 's1',
      courseId: 'c1',
      scorePoints: 90,
      maxPoints: 100,
      scale: grade.defaultGradeScale,
      comment: 'Nice',
    },
    session: permSess,
  })
  await grade.create(rG1, sG1)
  const { req: rG2, res: sG2 } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a2',
      userId: 's1',
      courseId: 'c1',
      scorePoints: 96,
      maxPoints: 100,
    },
    session: adminSess,
  })
  await grade.create(rG2, sG2)
  const { req: rDup, res: sDup } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a1',
      userId: 's1',
      courseId: 'c1',
      scorePoints: 80,
      maxPoints: 100,
    },
    session: adminSess,
  })
  await grade.create(rDup, sDup)
  const { req: rBadEnr, res: sBadEnr } = makeReqRes({
    body: {
      enrollmentId: 'e1',
      assignmentId: 'a9',
      userId: 's2',
      courseId: 'c1',
      scorePoints: 80,
      maxPoints: 100,
    },
    session: adminSess,
  })
  await grade.create(rBadEnr, sBadEnr)
  const { req: rG3, res: sG3 } = makeReqRes({
    body: {
      enrollmentId: 'e2',
      assignmentId: 'a3',
      userId: 's1',
      courseId: 'c2',
      scorePoints: 80,
      maxPoints: 100,
      scale: grade.defaultGradeScale,
    },
    session: adminSess,
  })
  await grade.create(rG3, sG3)
  const { req: rG4, res: sG4 } = makeReqRes({
    body: {
      enrollmentId: 'e3',
      assignmentId: 'a1',
      userId: 's2',
      courseId: 'c1',
      scorePoints: 70,
      maxPoints: 100,
      scale: grade.defaultGradeScale,
    },
    session: adminSess,
  })
  await grade.create(rG4, sG4)

  const { req: rListSpoof, res: sListSpoof } = makeReqRes({
    query: { userId: 's2' },
    session: s1Sess,
  })
  await grade.list(rListSpoof, sListSpoof)
  const { req: rListAdmin, res: sListAdmin } = makeReqRes({
    query: { userId: 's2' },
    session: adminSess,
  })
  await grade.list(rListAdmin, sListAdmin)

  const { req: rReadOther, res: sReadOther } = makeReqRes({
    params: { id: sG4.body.id },
    session: s1Sess,
  })
  await grade.read(rReadOther, sReadOther)
  const { req: rReadOwn, res: sReadOwn } = makeReqRes({
    params: { id: sG1.body.id },
    session: s1Sess,
  })
  await grade.read(rReadOwn, sReadOwn)

  const { req: rAvg, res: sAvg } = makeReqRes({ params: { enrollmentId: 'e1' }, session: s1Sess })
  await grade.courseAverage(rAvg, sAvg)
  const { req: rAvgRaw, res: sAvgRaw } = makeReqRes({
    params: { enrollmentId: 'e1' },
    query: { scale: 'raw' },
    session: s1Sess,
  })
  await grade.courseAverage(rAvgRaw, sAvgRaw)
  const { req: rAvgOther, res: sAvgOther } = makeReqRes({
    params: { enrollmentId: 'e1' },
    session: s2Sess,
  })
  await grade.courseAverage(rAvgOther, sAvgOther)
  const { req: rAvgMiss, res: sAvgMiss } = makeReqRes({
    params: { enrollmentId: 'missing' },
    session: adminSess,
  })
  await grade.courseAverage(rAvgMiss, sAvgMiss)

  const { req: rGpa, res: sGpa } = makeReqRes({ params: { userId: 's1' }, session: s1Sess })
  await grade.gpa(rGpa, sGpa)
  const { req: rGpaOther, res: sGpaOther } = makeReqRes({
    params: { userId: 's1' },
    session: s2Sess,
  })
  await grade.gpa(rGpaOther, sGpaOther)

  const { req: rTr, res: sTr } = makeReqRes({ params: { userId: 's1' }, session: s1Sess })
  await grade.transcript(rTr, sTr)
  const { req: rTrRaw, res: sTrRaw } = makeReqRes({
    params: { userId: 's1' },
    query: { scale: 'raw' },
    session: s1Sess,
  })
  await grade.transcript(rTrRaw, sTrRaw)

  const { req: rUpdStu, res: sUpdStu } = makeReqRes({
    params: { id: sG2.body.id },
    body: { scorePoints: 100 },
    session: s1Sess,
  })
  await grade.update(rUpdStu, sUpdStu)
  const { req: rUpdBad, res: sUpdBad } = makeReqRes({
    params: { id: sG2.body.id },
    body: { scorePoints: 150 },
    session: adminSess,
  })
  await grade.update(rUpdBad, sUpdBad)
  const { req: rUpdOk, res: sUpdOk } = makeReqRes({
    params: { id: sG2.body.id },
    body: { scorePoints: 100, scale: grade.defaultGradeScale },
    session: adminSess,
  })
  await grade.update(rUpdOk, sUpdOk)
  const avgAfter = await grade.getCourseAverage('e1', grade.defaultGradeScale)

  const { req: rDelStu, res: sDelStu } = makeReqRes({
    params: { id: sG4.body.id },
    session: s2Sess,
  })
  await grade.del(rDelStu, sDelStu)
  const { req: rDelOk, res: sDelOk } = makeReqRes({
    params: { id: sG4.body.id },
    session: adminSess,
  })
  await grade.del(rDelOk, sDelOk)
  const { req: rDelMiss, res: sDelMiss } = makeReqRes({
    params: { id: sG4.body.id },
    session: adminSess,
  })
  await grade.del(rDelMiss, sDelMiss)

  console.log(
    JSON.stringify({
      scaleChecks: [
        grade.toPercent(85, 100),
        grade.toPercent(10, 0),
        grade.resolveLetter(93, grade.defaultGradeScale),
        grade.resolveLetter(92.9, grade.defaultGradeScale),
        grade.resolveLetter(59, grade.defaultGradeScale),
      ],
      statuses: [
        s0.statusCode,
        sStuPost.statusCode,
        sNoFk.statusCode,
        sBadMax.statusCode,
        sOutRange.statusCode,
        sG1.statusCode,
        sG2.statusCode,
        sDup.statusCode,
        sBadEnr.statusCode,
        sG3.statusCode,
        sG4.statusCode,
        sReadOther.statusCode,
        sReadOwn.statusCode,
        sAvgOther.statusCode,
        sAvgMiss.statusCode,
        sGpaOther.statusCode,
        sUpdStu.statusCode,
        sUpdBad.statusCode,
        sUpdOk.statusCode,
        sDelStu.statusCode,
        sDelOk.statusCode,
        sDelMiss.statusCode,
      ],
      errorKeys: [
        s0.body.errorKey,
        sStuPost.body.errorKey,
        sNoFk.body.errorKey,
        sBadMax.body.errorKey,
        sOutRange.body.errorKey,
        sDup.body.errorKey,
        sBadEnr.body.errorKey,
        sReadOther.body.errorKey,
        sAvgMiss.body.errorKey,
        sUpdBad.body.errorKey,
        sDelMiss.body.errorKey,
      ],
      g1Letter: sG1.body.letter,
      g2Letter: sG2.body.letter,
      listCounts: [sListSpoof.body.data.length, sListAdmin.body.data.length],
      courseAvg: sAvg.body,
      courseAvgRawLetter: sAvgRaw.body.letter,
      gpa: sGpa.body,
      transcript: sTr.body,
      transcriptRawGpa: sTrRaw.body.gpa,
      updatedLetter: sUpdOk.body.letter,
      avgAfterPercent: avgAfter.averagePercent,
    }),
  )
} else if (kind === 'inventory') {
  const adminSess = { userId: 'adm1', permissions: ['inventory:manage'] }
  const u1Sess = { userId: 'u1' }
  const u2Sess = { userId: 'u2' }

  const { req: rUnauth, res: sUnauth } = makeReqRes({ params: { productId: 'p1' } })
  await inventory.getStock(rUnauth, sUnauth)
  const { req: rNonAdm, res: sNonAdm } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'set', quantity: 10 },
    session: u1Sess,
  })
  await inventory.updateStock(rNonAdm, sNonAdm)
  const { req: rBulkNonAdm, res: sBulkNonAdm } = makeReqRes({
    body: { adjustments: [] },
    session: u1Sess,
  })
  await inventory.bulkUpdate(rBulkNonAdm, sBulkNonAdm)
  const { req: rBadType, res: sBadType } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'bogus', quantity: 5 },
    session: adminSess,
  })
  await inventory.updateStock(rBadType, sBadType)
  const { req: rNeg, res: sNeg } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'set', quantity: -1 },
    session: adminSess,
  })
  await inventory.updateStock(rNeg, sNeg)

  const { req: rSet, res: sSet } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'set', quantity: 20, reason: 'init' },
    session: adminSess,
  })
  await inventory.updateStock(rSet, sSet)
  const { req: rAdd, res: sAdd } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'add', quantity: 5, reason: 'restock' },
    session: adminSess,
  })
  await inventory.updateStock(rAdd, sAdd)
  const { req: rVar, res: sVar } = makeReqRes({
    params: { productId: 'p1' },
    body: { variantId: 'v1', type: 'set', quantity: 8 },
    session: adminSess,
  })
  await inventory.updateStock(rVar, sVar)

  const { req: rResBadQty, res: sResBadQty } = makeReqRes({
    params: { productId: 'p1' },
    body: { quantity: 0, orderId: 'o1' },
    session: u1Sess,
  })
  await inventory.reserve(rResBadQty, sResBadQty)
  const { req: rResNoOrd, res: sResNoOrd } = makeReqRes({
    params: { productId: 'p1' },
    body: { quantity: 1 },
    session: u1Sess,
  })
  await inventory.reserve(rResNoOrd, sResNoOrd)
  const { req: rResMiss, res: sResMiss } = makeReqRes({
    params: { productId: 'nope' },
    body: { quantity: 1, orderId: 'o1' },
    session: u1Sess,
  })
  await inventory.reserve(rResMiss, sResMiss)

  const { req: rRes1, res: sRes1 } = makeReqRes({
    params: { productId: 'p1' },
    body: { quantity: 10, orderId: 'ord-1' },
    session: u1Sess,
  })
  await inventory.reserve(rRes1, sRes1)
  const { req: rResTooMany, res: sResTooMany } = makeReqRes({
    params: { productId: 'p1' },
    body: { quantity: 20, orderId: 'ord-2' },
    session: u2Sess,
  })
  await inventory.reserve(rResTooMany, sResTooMany)
  const { req: rRes2, res: sRes2 } = makeReqRes({
    params: { productId: 'p1' },
    body: { quantity: 5, orderId: 'ord-2' },
    session: u2Sess,
  })
  await inventory.reserve(rRes2, sRes2)

  const { req: rSetBelow, res: sSetBelow } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'set', quantity: 10 },
    session: adminSess,
  })
  await inventory.updateStock(rSetBelow, sSetBelow)
  const { req: rRemBelow, res: sRemBelow } = makeReqRes({
    params: { productId: 'p1' },
    body: { type: 'remove', quantity: 12 },
    session: adminSess,
  })
  await inventory.updateStock(rRemBelow, sRemBelow)

  const { req: rConfOther, res: sConfOther } = makeReqRes({
    params: { reservationId: sRes1.body.id },
    session: u2Sess,
  })
  await inventory.confirm(rConfOther, sConfOther)
  const { req: rConfOk, res: sConfOk } = makeReqRes({
    params: { reservationId: sRes1.body.id },
    session: u1Sess,
  })
  await inventory.confirm(rConfOk, sConfOk)
  const { req: rRelAdmin, res: sRelAdmin } = makeReqRes({
    params: { reservationId: sRes2.body.id },
    session: adminSess,
  })
  await inventory.release(rRelAdmin, sRelAdmin)
  const { req: rRelMiss, res: sRelMiss } = makeReqRes({
    params: { reservationId: sRes2.body.id },
    session: adminSess,
  })
  await inventory.release(rRelMiss, sRelMiss)

  const { req: rStockAfter, res: sStockAfter } = makeReqRes({
    params: { productId: 'p1' },
    session: u1Sess,
  })
  await inventory.getStock(rStockAfter, sStockAfter)

  const { req: rBulk, res: sBulk } = makeReqRes({
    body: {
      adjustments: [
        { productId: 'p2', type: 'set', quantity: 5 },
        { productId: 'p3', type: 'set', quantity: -1 },
        { productId: 'p1', type: 'remove', quantity: 20 },
      ],
    },
    session: adminSess,
  })
  await inventory.bulkUpdate(rBulk, sBulk)

  const { req: rAlertsDef, res: sAlertsDef } = makeReqRes({ session: u1Sess })
  await inventory.getAlerts(rAlertsDef, sAlertsDef)
  const { req: rAlertsCustom, res: sAlertsCustom } = makeReqRes({
    query: { threshold: '15' },
    session: u1Sess,
  })
  await inventory.getAlerts(rAlertsCustom, sAlertsCustom)
  const { req: rMov, res: sMov } = makeReqRes({ params: { productId: 'p1' }, session: u1Sess })
  await inventory.getMovements(rMov, sMov)

  console.log(
    JSON.stringify({
      statuses: [
        sUnauth.statusCode,
        sNonAdm.statusCode,
        sBulkNonAdm.statusCode,
        sBadType.statusCode,
        sNeg.statusCode,
        sSet.statusCode,
        sAdd.statusCode,
        sVar.statusCode,
        sResBadQty.statusCode,
        sResNoOrd.statusCode,
        sResMiss.statusCode,
        sRes1.statusCode,
        sResTooMany.statusCode,
        sRes2.statusCode,
        sSetBelow.statusCode,
        sRemBelow.statusCode,
        sConfOther.statusCode,
        sConfOk.statusCode,
        sRelAdmin.statusCode,
        sRelMiss.statusCode,
        sBulk.statusCode,
      ],
      errorKeys: [
        sUnauth.body.errorKey,
        sNonAdm.body.errorKey,
        sBulkNonAdm.body.errorKey,
        sBadType.body.errorKey,
        sNeg.body.errorKey,
        sResBadQty.body.errorKey,
        sResNoOrd.body.errorKey,
        sResMiss.body.errorKey,
        sResTooMany.body.errorKey,
        sSetBelow.body.errorKey,
        sRemBelow.body.errorKey,
        sConfOther.body.errorKey,
        sRelMiss.body.errorKey,
      ],
      stockInit: sSet.body,
      stockAdded: sAdd.body,
      stockVar: sVar.body,
      stockAfterSettle: sStockAfter.body,
      bulkSummary: {
        total: sBulk.body.total,
        succeeded: sBulk.body.succeeded,
        failed: sBulk.body.failed,
        errors: sBulk.body.results.map((r) => r.error ?? null),
      },
      alertsDefCount: sAlertsDef.body.length,
      alertsCustomCount: sAlertsCustom.body.length,
      movementsTotal: sMov.body.total,
      movementSummary: sMov.body.data.map((m) => [m.type, m.quantity]),
    }),
  )
} else if (kind === 'message') {
  const broadcasts = []
  bond('realtime', {
    async broadcast(roomId, event, payload) {
      broadcasts.push({ roomId, event, hasPayload: payload != null })
    },
  })

  const canon = message.canonicaliseParticipants('u2', 'u1')
  const { req: rSelf, res: sSelf } = makeReqRes({
    body: { participantId: 'u1' },
    session: { userId: 'u1' },
  })
  await message.createThread(rSelf, sSelf)

  const { req: rTh1, res: sTh1 } = makeReqRes({
    body: { participantId: 'u1' },
    session: { userId: 'u2' },
  })
  await message.createThread(rTh1, sTh1)
  const { req: rTh1Again, res: sTh1Again } = makeReqRes({
    body: { participantId: 'u2' },
    session: { userId: 'u1' },
  })
  await message.createThread(rTh1Again, sTh1Again)
  const th1 = sTh1.body

  const { req: rReadNon, res: sReadNon } = makeReqRes({
    params: { threadId: th1.id },
    session: { userId: 'u3' },
  })
  await message.readThread(rReadNon, sReadNon)
  const { req: rReadMiss, res: sReadMiss } = makeReqRes({
    params: { threadId: '00000000-0000-4000-8000-999999999999' },
    session: { userId: 'u1' },
  })
  await message.readThread(rReadMiss, sReadMiss)

  const { req: rSendBlank, res: sSendBlank } = makeReqRes({
    params: { threadId: th1.id },
    body: { body: '   ' },
    session: { userId: 'u1' },
  })
  await message.sendMessageHandler(rSendBlank, sSendBlank)
  const { req: rSendNon, res: sSendNon } = makeReqRes({
    params: { threadId: th1.id },
    body: { body: 'hi' },
    session: { userId: 'u3' },
  })
  await message.sendMessageHandler(rSendNon, sSendNon)

  const { req: rM1, res: sM1 } = makeReqRes({
    params: { threadId: th1.id },
    body: {
      body: 'Hello B',
      attachments: [{ url: 'https://example.com/a.png', mime: 'image/png' }],
    },
    session: { userId: 'u1' },
  })
  await message.sendMessageHandler(rM1, sM1)
  const { req: rM2, res: sM2 } = makeReqRes({
    params: { threadId: th1.id },
    body: { body: 'Second msg' },
    session: { userId: 'u1' },
  })
  await message.sendMessageHandler(rM2, sM2)
  const { req: rM3, res: sM3 } = makeReqRes({
    params: { threadId: th1.id },
    body: { body: 'Reply' },
    session: { userId: 'u2' },
  })
  await message.sendMessageHandler(rM3, sM3)

  const { req: rUnr1, res: sUnr1 } = makeReqRes({ session: { userId: 'u1' } })
  await message.unreadCount(rUnr1, sUnr1)
  const { req: rUnr2, res: sUnr2 } = makeReqRes({ session: { userId: 'u2' } })
  await message.unreadCount(rUnr2, sUnr2)

  const { req: rMkNon, res: sMkNon } = makeReqRes({
    params: { threadId: th1.id },
    session: { userId: 'u3' },
  })
  await message.markReadHandler(rMkNon, sMkNon)
  const { req: rMk2, res: sMk2 } = makeReqRes({
    params: { threadId: th1.id },
    session: { userId: 'u2' },
  })
  await message.markReadHandler(rMk2, sMk2)
  const { req: rUnr2After, res: sUnr2After } = makeReqRes({ session: { userId: 'u2' } })
  await message.unreadCount(rUnr2After, sUnr2After)

  const { req: rEditOther, res: sEditOther } = makeReqRes({
    params: { messageId: sM1.body.id },
    body: { body: 'hack' },
    session: { userId: 'u2' },
  })
  await message.editMessageHandler(rEditOther, sEditOther)
  const { req: rEditOk, res: sEditOk } = makeReqRes({
    params: { messageId: sM1.body.id },
    body: { body: 'Hello B (edited)' },
    session: { userId: 'u1' },
  })
  await message.editMessageHandler(rEditOk, sEditOk)

  const { req: rDelOther, res: sDelOther } = makeReqRes({
    params: { messageId: sM2.body.id },
    session: { userId: 'u2' },
  })
  await message.deleteMessageHandler(rDelOther, sDelOther)
  const { req: rDelOk, res: sDelOk } = makeReqRes({
    params: { messageId: sM2.body.id },
    session: { userId: 'u1' },
  })
  await message.deleteMessageHandler(rDelOk, sDelOk)
  const { req: rDelAgain, res: sDelAgain } = makeReqRes({
    params: { messageId: sM2.body.id },
    session: { userId: 'u1' },
  })
  await message.deleteMessageHandler(rDelAgain, sDelAgain)
  const { req: rEditDeleted, res: sEditDeleted } = makeReqRes({
    params: { messageId: sM2.body.id },
    body: { body: 'revive' },
    session: { userId: 'u1' },
  })
  await message.editMessageHandler(rEditDeleted, sEditDeleted)

  const { req: rListMsgs, res: sListMsgs } = makeReqRes({
    params: { threadId: th1.id },
    session: { userId: 'u1' },
  })
  await message.listMessagesHandler(rListMsgs, sListMsgs)
  const msgCount = await message.countMessages(th1.id)

  const th2 = await message.getOrCreateThread('u1', 'u3')
  await message.sendMessage(th2.id, 'u3', 'Hi from u3')
  const { req: rListTh, res: sListTh } = makeReqRes({ session: { userId: 'u1' } })
  await message.listThreads(rListTh, sListTh)

  console.log(
    JSON.stringify({
      canon,
      sameThreadId: th1.id === sTh1Again.body.id,
      participants: [th1.participantAId, th1.participantBId],
      statuses: [
        sSelf.statusCode,
        sTh1.statusCode,
        sReadNon.statusCode,
        sReadMiss.statusCode,
        sSendBlank.statusCode,
        sSendNon.statusCode,
        sM1.statusCode,
        sMkNon.statusCode,
        sMk2.statusCode,
        sEditOther.statusCode,
        sEditOk.statusCode,
        sDelOther.statusCode,
        sDelOk.statusCode,
        sDelAgain.statusCode,
        sEditDeleted.statusCode,
      ],
      errorKeys: [
        sSelf.body.errorKey,
        sReadNon.body.errorKey,
        sReadMiss.body.errorKey,
        sSendBlank.body.errorKey,
        sSendNon.body.errorKey,
        sMkNon.body.errorKey,
        sEditOther.body.errorKey,
        sDelOther.body.errorKey,
        sEditDeleted.body.errorKey,
      ],
      unreads: [sUnr1.body.unreadCount, sUnr2.body.unreadCount, sUnr2After.body.unreadCount],
      editedBody: sEditOk.body.body,
      editedHasTimestamp: sEditOk.body.editedAt !== null,
      listedCount: sListMsgs.body.data.length,
      msgCount,
      deletedMsgShape: sListMsgs.body.data
        .filter((m) => m.id === sM2.body.id)
        .map((m) => ({
          body: m.body,
          attCount: m.attachments.length,
          isDeleted: m.deletedAt !== null,
        }))[0],
      threadsOrderedNewestFirst: sListTh.body.data[0].id === th2.id,
      threadCount: sListTh.body.data.length,
      broadcastEvents: broadcasts.map((b) => [
        b.roomId === message.threadRoomId(th1.id) || b.roomId === message.threadRoomId(th2.id),
        b.event,
        b.hasPayload,
      ]),
    }),
  )
} else if (kind === 'order') {
  order.setOrderMerchantAuthorizer(null)
  store.missingTables.add('products')

  const { req: r0, res: s0 } = makeReqRes({ body: {} })
  await order.create(r0, s0)
  const { req: rEmpty, res: sEmpty } = makeReqRes({
    body: { items: [] },
    session: { userId: 'u1' },
  })
  await order.create(rEmpty, sEmpty)
  const { req: rBadItem, res: sBadItem } = makeReqRes({
    body: { items: [{ productId: 'p1', name: 'X', price: -5, quantity: 1 }] },
    session: { userId: 'u1' },
  })
  await order.create(rBadItem, sBadItem)
  const { req: rBadAmt, res: sBadAmt } = makeReqRes({
    body: { items: [{ productId: 'p1', name: 'X', price: 10, quantity: 1 }], discount: -1 },
    session: { userId: 'u1' },
  })
  await order.create(rBadAmt, sBadAmt)

  const { req: rO1, res: sO1 } = makeReqRes({
    body: {
      items: [
        { productId: 'p1', name: 'Widget', price: 10.5, quantity: 2 },
        { productId: 'p2', name: 'Gadget', price: 5.25, quantity: 1 },
      ],
      discount: 2,
      tax: 1.5,
      shipping: 3,
      notes: 'Leave at door',
    },
    session: { userId: 'u1' },
  })
  await order.create(rO1, sO1)
  const o1 = sO1.body

  // Now enable catalog tables for server-side re-pricing!
  store.missingTables.delete('products')
  await store.create('products', { id: 'cat1', name: 'Coat', price: 25, deletedAt: null })
  await store.create('products', { id: 'cat2', name: 'Shoes', price: 40, deletedAt: null })
  await store.create('products', {
    id: 'del1',
    name: 'Retired',
    price: 10,
    deletedAt: '2026-01-01T00:00:00.000Z',
  })
  await store.create('product_variants', {
    id: 'v1',
    productId: 'cat2',
    name: 'Size 10',
    price: 35,
  })

  const { req: rO2, res: sO2 } = makeReqRes({
    body: {
      items: [
        { productId: 'cat1', name: 'Coat', price: 0.01, quantity: 2 },
        { productId: 'cat2', variantId: 'v1', name: 'Shoes 10', price: 0.01, quantity: 1 },
      ],
    },
    session: { userId: 'u1' },
  })
  await order.create(rO2, sO2)
  const o2 = sO2.body

  const { req: rDelProd, res: sDelProd } = makeReqRes({
    body: { items: [{ productId: 'del1', name: 'Retired', price: 10, quantity: 1 }] },
    session: { userId: 'u1' },
  })
  await order.create(rDelProd, sDelProd)
  const { req: rUnkProd, res: sUnkProd } = makeReqRes({
    body: { items: [{ productId: 'nope', name: 'Unknown', price: 10, quantity: 1 }] },
    session: { userId: 'u1' },
  })
  await order.create(rUnkProd, sUnkProd)

  const { req: rNoAuthz, res: sNoAuthz } = makeReqRes({
    params: { id: o1.id },
    body: { status: 'confirmed' },
    session: { userId: 'u1' },
  })
  await order.updateStatus(rNoAuthz, sNoAuthz)
  const { req: rOtherRead, res: sOtherRead } = makeReqRes({
    params: { id: o1.id },
    session: { userId: 'u2' },
  })
  await order.read(rOtherRead, sOtherRead)
  const { req: rOtherCancel, res: sOtherCancel } = makeReqRes({
    params: { id: o1.id },
    session: { userId: 'u2' },
  })
  await order.cancel(rOtherCancel, sOtherCancel)

  const { req: rBuyerCancel, res: sBuyerCancel } = makeReqRes({
    params: { id: o1.id },
    body: { reason: 'oops' },
    session: { userId: 'u1' },
  })
  await order.cancel(rBuyerCancel, sBuyerCancel)
  const { req: rCancelAgain, res: sCancelAgain } = makeReqRes({
    params: { id: o1.id },
    session: { userId: 'u1' },
  })
  await order.cancel(rCancelAgain, sCancelAgain)

  order.setOrderMerchantAuthorizer((_row, uid) => uid === 'merchant-1')

  const { req: rBadSt, res: sBadSt } = makeReqRes({
    params: { id: o2.id },
    body: { status: 'bogus' },
    session: { userId: 'merchant-1' },
  })
  await order.updateStatus(rBadSt, sBadSt)
  const { req: rJump, res: sJump } = makeReqRes({
    params: { id: o2.id },
    body: { status: 'shipped' },
    session: { userId: 'merchant-1' },
  })
  await order.updateStatus(rJump, sJump)
  const { req: rRefEarly, res: sRefEarly } = makeReqRes({
    params: { id: o2.id },
    body: { amount: 10 },
    session: { userId: 'merchant-1' },
  })
  await order.refund(rRefEarly, sRefEarly)

  const stepStatuses = []
  for (const st of ['confirmed', 'processing', 'shipped', 'delivered']) {
    const { req: rStep, res: sStep } = makeReqRes({
      params: { id: o2.id },
      body: { status: st },
      session: { userId: 'merchant-1' },
    })
    await order.updateStatus(rStep, sStep)
    stepStatuses.push(sStep.statusCode)
  }

  const { req: rCancelDeliv, res: sCancelDeliv } = makeReqRes({
    params: { id: o2.id },
    session: { userId: 'merchant-1' },
  })
  await order.cancel(rCancelDeliv, sCancelDeliv)
  const { req: rRefTooBig, res: sRefTooBig } = makeReqRes({
    params: { id: o2.id },
    body: { amount: 999 },
    session: { userId: 'merchant-1' },
  })
  await order.refund(rRefTooBig, sRefTooBig)
  const { req: rRefOk, res: sRefOk } = makeReqRes({
    params: { id: o2.id },
    body: { amount: 30, reason: 'damaged' },
    session: { userId: 'merchant-1' },
  })
  await order.refund(rRefOk, sRefOk)
  const { req: rRefAgain, res: sRefAgain } = makeReqRes({
    params: { id: o2.id },
    body: { amount: 5 },
    session: { userId: 'merchant-1' },
  })
  await order.refund(rRefAgain, sRefAgain)

  const { req: rHist, res: sHist } = makeReqRes({
    params: { id: o2.id },
    session: { userId: 'u1' },
  })
  await order.getHistory(rHist, sHist)
  const { req: rListAll, res: sListAll } = makeReqRes({ session: { userId: 'u1' } })
  await order.list(rListAll, sListAll)
  const { req: rListRef, res: sListRef } = makeReqRes({
    query: { status: 'refunded' },
    session: { userId: 'u1' },
  })
  await order.list(rListRef, sListRef)

  console.log(
    JSON.stringify({
      statuses: [
        s0.statusCode,
        sEmpty.statusCode,
        sBadItem.statusCode,
        sBadAmt.statusCode,
        sO1.statusCode,
        sO2.statusCode,
        sDelProd.statusCode,
        sUnkProd.statusCode,
        sNoAuthz.statusCode,
        sOtherRead.statusCode,
        sOtherCancel.statusCode,
        sBuyerCancel.statusCode,
        sCancelAgain.statusCode,
        sBadSt.statusCode,
        sJump.statusCode,
        sRefEarly.statusCode,
        ...stepStatuses,
        sCancelDeliv.statusCode,
        sRefTooBig.statusCode,
        sRefOk.statusCode,
        sRefAgain.statusCode,
      ],
      errorKeys: [
        s0.body.errorKey,
        sEmpty.body.errorKey,
        sBadItem.body.errorKey,
        sBadAmt.body.errorKey,
        sDelProd.body.errorKey,
        sUnkProd.body.errorKey,
        sNoAuthz.body.errorKey,
        sOtherRead.body.errorKey,
        sOtherCancel.body.errorKey,
        sCancelAgain.body.errorKey,
        sBadSt.body.errorKey,
        sJump.body.errorKey,
        sRefEarly.body.errorKey,
        sCancelDeliv.body.errorKey,
        sRefTooBig.body.errorKey,
        sRefAgain.body.errorKey,
      ],
      o1Totals: [o1.subtotal, o1.discount, o1.tax, o1.shipping, o1.total],
      o1ItemIds: o1.items.map((i) => i.productId),
      o2Repriced: o2.items.map((i) => i.price),
      o2Totals: [o2.subtotal, o2.total],
      refundResult: { amount: sRefOk.body.amount, status: sRefOk.body.status },
      historyStatuses: sHist.body.map((e) => e.status),
      lastEventMeta: sHist.body[sHist.body.length - 1].metadata,
      listTotals: [sListAll.body.total, sListRef.body.total],
    }),
  )
} else if (kind === 'property') {
  const { req: r0, res: s0 } = makeReqRes({ body: {} })
  await property.create(r0, s0)
  const { req: rNoName, res: sNoName } = makeReqRes({
    body: { name: '  ' },
    session: { userId: 'u1' },
  })
  await property.create(rNoName, sNoName)
  const { req: rBadAddr, res: sBadAddr } = makeReqRes({
    body: { name: 'Villa', addressLine1: '1 St', city: 'Austin', countryCode: 'USA' },
    session: { userId: 'u1' },
  })
  await property.create(rBadAddr, sBadAddr)
  const { req: rBadLat, res: sBadLat } = makeReqRes({
    body: { name: 'Villa', addressLine1: '1 St', city: 'Austin', countryCode: 'us', latitude: 95 },
    session: { userId: 'u1' },
  })
  await property.create(rBadLat, sBadLat)
  const { req: rBadSlug, res: sBadSlug } = makeReqRes({
    body: { name: '!!!', addressLine1: '1 St', city: 'Austin', countryCode: 'us' },
    session: { userId: 'u1' },
  })
  await property.create(rBadSlug, sBadSlug)

  const { req: rP1, res: sP1 } = makeReqRes({
    body: { name: 'Sunset Villa', addressLine1: '100 Main St', city: 'Denver', countryCode: 'us' },
    session: { userId: 'u1' },
  })
  await property.create(rP1, sP1)
  const p1 = sP1.body
  const { req: rP2, res: sP2 } = makeReqRes({
    body: {
      name: 'Sunset Villa',
      type: 'house',
      status: 'active',
      addressLine1: '200 Oak Ave',
      city: 'Austin',
      countryCode: 'us',
    },
    session: { userId: 'u1' },
  })
  await property.create(rP2, sP2)
  const p2 = sP2.body

  const { req: rDraftAnon, res: sDraftAnon } = makeReqRes({ params: { id: p1.id } })
  await property.read(rDraftAnon, sDraftAnon)
  const { req: rDraftOther, res: sDraftOther } = makeReqRes({
    params: { id: p1.id },
    session: { userId: 'u2' },
  })
  await property.read(rDraftOther, sDraftOther)
  const { req: rDraftOwner, res: sDraftOwner } = makeReqRes({
    params: { id: p1.id },
    session: { userId: 'u1' },
  })
  await property.read(rDraftOwner, sDraftOwner)

  const { req: rListAnonDraft, res: sListAnonDraft } = makeReqRes({ query: { status: 'draft' } })
  await property.list(rListAnonDraft, sListAnonDraft)
  const { req: rListU2Draft, res: sListU2Draft } = makeReqRes({
    query: { status: 'draft' },
    session: { userId: 'u2' },
  })
  await property.list(rListU2Draft, sListU2Draft)
  const { req: rListU1Draft, res: sListU1Draft } = makeReqRes({
    query: { status: 'draft' },
    session: { userId: 'u1' },
  })
  await property.list(rListU1Draft, sListU1Draft)
  const { req: rListHouse, res: sListHouse } = makeReqRes({
    query: { type: 'house', city: 'Austin' },
  })
  await property.list(rListHouse, sListHouse)

  const { req: rUpdOther, res: sUpdOther } = makeReqRes({
    params: { id: p1.id },
    body: { status: 'active' },
    session: { userId: 'u2' },
  })
  await property.update(rUpdOther, sUpdOther)
  const { req: rUpdOk, res: sUpdOk } = makeReqRes({
    params: { id: p1.id },
    body: { status: 'active', countryCode: 'ca' },
    session: { userId: 'u1' },
  })
  await property.update(rUpdOk, sUpdOk)

  const { req: rUnitOther, res: sUnitOther } = makeReqRes({
    params: { id: p1.id },
    body: { name: '101' },
    session: { userId: 'u2' },
  })
  await property.createUnit(rUnitOther, sUnitOther)
  const { req: rUnitNoName, res: sUnitNoName } = makeReqRes({
    params: { id: p1.id },
    body: { name: '' },
    session: { userId: 'u1' },
  })
  await property.createUnit(rUnitNoName, sUnitNoName)
  const { req: rUnitBadBed, res: sUnitBadBed } = makeReqRes({
    params: { id: p1.id },
    body: { name: '101', bedrooms: -1 },
    session: { userId: 'u1' },
  })
  await property.createUnit(rUnitBadBed, sUnitBadBed)
  const { req: rUnit1, res: sUnit1 } = makeReqRes({
    params: { id: p1.id },
    body: {
      name: '101',
      floor: 1,
      bedrooms: 2,
      bathrooms: 1,
      maxOccupancy: 4,
      areaSquareMetres: 75.5,
    },
    session: { userId: 'u1' },
  })
  await property.createUnit(rUnit1, sUnit1)
  const { req: rUnit2, res: sUnit2 } = makeReqRes({
    params: { id: p1.id },
    body: { name: '102' },
    session: { userId: 'u1' },
  })
  await property.createUnit(rUnit2, sUnit2)
  const { req: rP1AfterUnits, res: sP1AfterUnits } = makeReqRes({ params: { id: p1.id } })
  await property.read(rP1AfterUnits, sP1AfterUnits)

  const { req: rPh1, res: sPh1 } = makeReqRes({
    params: { id: p1.id },
    body: { url: 'https://example.com/2.jpg', position: 2 },
    session: { userId: 'u1' },
  })
  await property.createPhoto(rPh1, sPh1)
  const { req: rPh2, res: sPh2 } = makeReqRes({
    params: { id: p1.id },
    body: { url: 'https://example.com/0.jpg', position: 0 },
    session: { userId: 'u1' },
  })
  await property.createPhoto(rPh2, sPh2)
  const { req: rListPh, res: sListPh } = makeReqRes({ params: { id: p1.id } })
  await property.listPhotos(rListPh, sListPh)

  const { req: rAm1, res: sAm1 } = makeReqRes({
    params: { id: p1.id },
    body: { code: ' Pool ', label: 'Swimming Pool' },
    session: { userId: 'u1' },
  })
  await property.createAmenity(rAm1, sAm1)
  const { req: rAmDup, res: sAmDup } = makeReqRes({
    params: { id: p1.id },
    body: { code: 'POOL', label: 'Dup' },
    session: { userId: 'u1' },
  })
  await property.createAmenity(rAmDup, sAmDup)
  const { req: rAm2, res: sAm2 } = makeReqRes({
    params: { id: p1.id },
    body: { code: 'gym', label: 'Gym' },
    session: { userId: 'u1' },
  })
  await property.createAmenity(rAm2, sAm2)
  const { req: rListAm, res: sListAm } = makeReqRes({ params: { id: p1.id } })
  await property.listAmenities(rListAm, sListAm)

  const { req: rDelOther, res: sDelOther } = makeReqRes({
    params: { id: p2.id },
    session: { userId: 'u2' },
  })
  await property.del(rDelOther, sDelOther)
  const { req: rDelOk, res: sDelOk } = makeReqRes({
    params: { id: p2.id },
    session: { userId: 'u1' },
  })
  await property.del(rDelOk, sDelOk)
  const { req: rReadDeleted, res: sReadDeleted } = makeReqRes({
    params: { id: p2.id },
    session: { userId: 'u1' },
  })
  await property.read(rReadDeleted, sReadDeleted)
  const { req: rUnitsDeleted, res: sUnitsDeleted } = makeReqRes({
    params: { id: p2.id },
    session: { userId: 'u1' },
  })
  await property.listUnits(rUnitsDeleted, sUnitsDeleted)
  const { req: rListFinal, res: sListFinal } = makeReqRes()
  await property.list(rListFinal, sListFinal)

  console.log(
    JSON.stringify({
      statuses: [
        s0.statusCode,
        sNoName.statusCode,
        sBadAddr.statusCode,
        sBadLat.statusCode,
        sBadSlug.statusCode,
        sP1.statusCode,
        sP2.statusCode,
        sDraftAnon.statusCode,
        sDraftOther.statusCode,
        sDraftOwner.statusCode,
        sUpdOther.statusCode,
        sUpdOk.statusCode,
        sUnitOther.statusCode,
        sUnitNoName.statusCode,
        sUnitBadBed.statusCode,
        sUnit1.statusCode,
        sUnit2.statusCode,
        sAm1.statusCode,
        sAmDup.statusCode,
        sAm2.statusCode,
        sDelOther.statusCode,
        sDelOk.statusCode,
        sReadDeleted.statusCode,
        sUnitsDeleted.statusCode,
      ],
      errorKeys: [
        s0.body.errorKey,
        sNoName.body.errorKey,
        sBadAddr.body.errorKey,
        sBadLat.body.errorKey,
        sBadSlug.body.errorKey,
        sDraftAnon.body.errorKey,
        sUpdOther.body.errorKey,
        sUnitNoName.body.errorKey,
        sUnitBadBed.body.errorKey,
        sAmDup.body.errorKey,
        sReadDeleted.body.errorKey,
      ],
      slugs: [p1.slug, p2.slug],
      p1Defaults: [p1.type, p1.status, p1.countryCode, p1.unitCount],
      p1Updated: [sUpdOk.body.status, sUpdOk.body.countryCode],
      p1UnitCountAfter: sP1AfterUnits.body.unitCount,
      listCounts: [
        sListAnonDraft.body.data.length,
        sListU2Draft.body.data.length,
        sListU1Draft.body.data.length,
        sListHouse.body.data.length,
        sListFinal.body.data.length,
      ],
      photoPositions: sListPh.body.map((p) => p.position),
      amenityCodes: sListAm.body.map((a) => a.code),
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
