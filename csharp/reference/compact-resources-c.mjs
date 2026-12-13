import { text as readStdin } from 'node:stream/consumers'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import * as activityFeed from '@molecule/api-resource-activity-feed'
import * as address from '@molecule/api-resource-address'
import * as aiConversation from '@molecule/api-resource-ai-conversation'
import * as paymentMethod from '@molecule/api-resource-payment-method'
import * as review from '@molecule/api-resource-review'
import * as product from '@molecule/api-resource-product'
import * as roomType from '@molecule/api-resource-room-type'
import * as tag from '@molecule/api-resource-tag'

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
      case '>=':
        return String(v ?? '') >= String(cond.value ?? '')
      case '<':
        return String(v ?? '') < String(cond.value ?? '')
      case '<=':
        return String(v ?? '') <= String(cond.value ?? '')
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
        if (typeof av === 'boolean' && typeof bv === 'boolean') {
          const cmp = av === bv ? 0 : av ? 1 : -1
          return o.direction === 'desc' ? -cmp : cmp
        }
        const cmp = String(av ?? '').localeCompare(String(bv ?? ''))
        if (cmp !== 0) return o.direction === 'desc' ? -cmp : cmp
      }
      return 0
    })
  }
  return {
    tables,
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

function makeReqRes({ params = {}, query = {}, body = {}, session = undefined } = {}) {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    chunks: [],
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
    setHeader(k, v) {
      this.headers[k] = v
    },
    flushHeaders() {},
    write(chunk) {
      this.chunks.push(chunk)
    },
    end() {
      this.ended = true
    },
  }
  const req = { params, query, body, headers: {} }
  return { req, res }
}

const store = createMemStore()
setStore(store)

const kind = (process.argv[2] ?? (await readStdin(process.stdin))).trim()

if (kind === 'activity-feed') {
  const a1 = await activityFeed.logActivity('u1', {
    action: 'created',
    resourceType: 'post',
    resourceId: 'p1',
    metadata: { k: 1 },
  })
  const a2 = await activityFeed.logActivity('u2', {
    action: 'updated',
    resourceType: 'post',
    resourceId: 'p1',
  })
  const a3 = await activityFeed.logActivity('u1', {
    action: 'created',
    resourceType: 'order',
    resourceId: 'o1',
  })
  const unseen0 = await activityFeed.getUnseenCount('u9')
  await activityFeed.markSeen('u9', a1.id)
  const unseen1 = await activityFeed.getUnseenCount('u9')
  await activityFeed.markSeen('u9', a3.id)
  const unseen2 = await activityFeed.getUnseenCount('u9')
  const feed = await activityFeed.getFeed('u9', { resourceType: 'post' })
  const timeline = await activityFeed.getTimeline('post', 'p1')
  console.log(
    JSON.stringify({
      unseen: [unseen0, unseen1, unseen2],
      feedTotal: feed.total,
      timelineTotal: timeline.total,
      a2Actor: a2.actorId,
      validOk: activityFeed.createActivitySchema.safeParse({
        action: 'x',
        resourceType: 'post',
        resourceId: '1',
      }).success,
      validBad: activityFeed.createActivitySchema.safeParse({
        action: '',
        resourceType: 'post',
        resourceId: '1',
      }).success,
    }),
  )
} else if (kind === 'address') {
  const a1 = await address.createAddress({
    userId: 'u1',
    recipientName: 'Alice',
    line1: '1 Main St',
    city: 'Austin',
    postalCode: '78701',
    countryIso: 'us',
    isDefaultShipping: true,
    isDefaultBilling: true,
  })
  const a2 = await address.createAddress({
    userId: 'u1',
    recipientName: 'Alice Work',
    line1: '2 Oak Ave',
    city: 'Austin',
    postalCode: '78702',
    countryIso: 'ca',
    isDefaultShipping: true,
  })
  const a1After = await address.getAddress('u1', a1.id)
  const crossUser = await address.getAddress('u2', a1.id)
  const defShip = await address.getDefaultAddress('u1', 'shipping')
  const defBill = await address.getDefaultAddress('u1', 'billing')
  await address.setDefault('u1', a2.id, 'billing')
  const defBill2 = await address.getDefaultAddress('u1', 'billing')
  const cnt1 = await address.countAddresses('u1')
  const delCross = await address.deleteAddress('u2', a1.id)
  const delOk = await address.deleteAddress('u1', a1.id)
  const cnt2 = await address.countAddresses('u1')
  console.log(
    JSON.stringify({
      iso1: a1.countryIso,
      iso2: a2.countryIso,
      a1ShipCleared: a1After.isDefaultShipping,
      a1BillKept: a1After.isDefaultBilling,
      crossUser,
      defShipCity: defShip.postalCode,
      defBillCity: defBill.postalCode,
      defBill2City: defBill2.postalCode,
      counts: [cnt1, cnt2],
      delCross,
      delOk,
      badIso: address.createAddressSchema.safeParse({
        recipientName: 'A',
        line1: '1',
        city: 'C',
        postalCode: '1',
        countryIso: 'USA',
      }).success,
    }),
  )
} else if (kind === 'ai-conversation') {
  await store.create('projects', { id: 'proj1', userId: 'u1', name: 'Demo' })
  bond('ai', {
    name: 'mock',
    async *chat(params) {
      yield { type: 'text', content: `echo:${params.messages.length}` }
      yield { type: 'tool_use', id: 'tc1', name: 'read', input: { path: 'a.txt' } }
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } }
    },
  })
  const { req: r0, res: s0 } = makeReqRes({
    params: { projectId: 'proj1' },
    body: {},
    session: { userId: 'u1' },
  })
  await aiConversation.chat(r0, s0)
  const { req: r1, res: s1 } = makeReqRes({
    params: { projectId: 'proj1' },
    body: {
      message: 'hello',
      attachments: [
        { mediaType: 'image/png', data: 'abc' },
        { mediaType: 'application/pdf', data: 'def', filename: 'spec.pdf' },
        { mediaType: 'text/plain', data: 'ghi', filename: 'note.txt' },
      ],
    },
    session: { userId: 'u1' },
  })
  await aiConversation.chat(r1, s1)
  const { req: r2, res: s2 } = makeReqRes({
    params: { projectId: 'proj1' },
    body: { aiContext: ['bad'] },
    session: { userId: 'u1' },
  })
  await aiConversation.update(r2, s2)
  const { req: r3, res: s3 } = makeReqRes({
    params: { projectId: 'proj1' },
    body: { aiContext: { system: 'Be helpful' } },
    session: { userId: 'u1' },
  })
  await aiConversation.update(r3, s3)
  const events = s1.chunks
    .map((c) => c.replace(/^data: /, '').trim())
    .map((j) => JSON.parse(j))
    .map((e) => e.type)
  console.log(
    JSON.stringify({
      emptyStatus: s0.statusCode,
      emptyKey: s0.body.errorKey,
      eventTypes: events,
      badCtxStatus: s2.statusCode,
      badCtxKey: s2.body.errorKey,
      updSystem: s3.body.aiContext.system,
      msgCount: s3.body.messages.length,
      assistantContent: s3.body.messages[1].content,
      toolCount: s3.body.messages[1].toolCalls.length,
    }),
  )
} else if (kind === 'payment-method') {
  let detached = []
  bond('payments', 'stripe', {
    async createSetupIntent({ customerId }) {
      return { id: 'seti_1', clientSecret: 'seti_sec_1', customerId: customerId ?? 'cus_1' }
    },
    async getPaymentMethod(pmId) {
      if (pmId === 'pm_1')
        return {
          id: 'pm_1',
          customerId: 'cus_1',
          brand: 'visa',
          last4: '4242',
          expMonth: 12,
          expYear: 2030,
        }
      if (pmId === 'pm_2')
        return {
          id: 'pm_2',
          customerId: 'cus_1',
          brand: 'mastercard',
          last4: '5555',
          expMonth: 6,
          expYear: 2029,
        }
      return null
    },
    async detachPaymentMethod(pmId) {
      detached.push(pmId)
      return true
    },
  })
  const intent = await paymentMethod.createSetupIntent('u1')
  const pm1 = await paymentMethod.attachPaymentMethod('u1', 'pm_1')
  const pm1Dup = await paymentMethod.attachPaymentMethod('u1', 'pm_1')
  const pm2 = await paymentMethod.attachPaymentMethod('u1', 'pm_2')
  const promoted = await paymentMethod.setDefaultPaymentMethod('u1', pm2.id)
  const pm1After = await paymentMethod.getPaymentMethod(pm1.id, 'u1')
  const crossGet = await paymentMethod.getPaymentMethod(pm1.id, 'u2')
  const delCross = await paymentMethod.deletePaymentMethod(pm1.id, 'u2')
  const delOk = await paymentMethod.deletePaymentMethod(pm1.id, 'u1')
  const list = await paymentMethod.listPaymentMethods('u1')
  console.log(
    JSON.stringify({
      intentProvider: intent.provider,
      intentCustomer: intent.customerId,
      pm1Default: pm1.isDefault,
      pm1DupSameId: pm1Dup.id === pm1.id,
      pm2InitDefault: pm2.isDefault,
      promotedDefault: promoted.isDefault,
      pm1Cleared: pm1After.isDefault,
      crossGet,
      delCross,
      delOk,
      detached,
      remainingCount: list.length,
    }),
  )
} else if (kind === 'review') {
  const r1 = await review.createReview('product', 'p1', 'u1', {
    rating: 5,
    title: 'Great',
    body: 'Loved it',
  })
  const r2 = await review.createReview('product', 'p1', 'u2', {
    rating: 4,
    title: 'Good',
    body: 'Solid',
  })
  const r3 = await review.createReview('product', 'p1', 'u3', {
    rating: 2,
    title: 'Meh',
    body: 'Okay',
  })
  const nonOwnerUpd = await review.updateReview(r1.id, 'u2', { rating: 1 })
  const ownerUpd = await review.updateReview(r1.id, 'u1', { title: 'Awesome' })
  await review.markHelpful(r1.id, 'u2')
  await review.markHelpful(r1.id, 'u2')
  await review.markHelpful(r1.id, 'u3')
  const r1After = await review.getReviewById(r1.id)
  const stats = await review.getAverageRating('product', 'p1')
  const delWrong = await review.deleteReview(r2.id, 'u1')
  const delOk = await review.deleteReview(r3.id, 'u3')
  const list = await review.getReviewsByResource('product', 'p1')
  console.log(
    JSON.stringify({
      nonOwnerUpd,
      ownerUpdTitle: ownerUpd.title,
      helpful: r1After.helpful,
      stats,
      delWrong,
      delOk,
      remaining: list.total,
      badRating: review.createReviewSchema.safeParse({ rating: 6, title: 'x', body: 'y' }).success,
    }),
  )
} else if (kind === 'product') {
  const { req: unauthR, res: unauthS } = makeReqRes({ body: { name: 'Shirt', price: 1999 } })
  await product.create(unauthR, unauthS)
  const { req: nonAdmR, res: nonAdmS } = makeReqRes({
    body: { name: 'Shirt', price: 1999 },
    session: { userId: 'u1' },
  })
  await product.create(nonAdmR, nonAdmS)
  const { req: badPriceR, res: badPriceS } = makeReqRes({
    body: { name: 'Shirt', price: -5 },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.create(badPriceR, badPriceS)
  const { req: p1R, res: p1S } = makeReqRes({
    body: { name: 'Blue Shirt', price: 1999, inventory: 10 },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.create(p1R, p1S)
  const { req: p2R, res: p2S } = makeReqRes({
    body: { name: 'Blue Shirt', price: 2499 },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.create(p2R, p2S)
  const { req: vR, res: vS } = makeReqRes({
    params: { id: p1S.body.id },
    body: { name: 'Large', sku: 'BS-L', price: 2099 },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.createVariant(vR, vS)
  const { req: updR, res: updS } = makeReqRes({
    params: { id: p1S.body.id },
    body: { status: 'active', price: 1799 },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.update(updR, updS)
  const { req: delR, res: delS } = makeReqRes({
    params: { id: p2S.body.id },
    session: { userId: 'a1', isAdmin: true },
  })
  await product.del(delR, delS)
  console.log(
    JSON.stringify({
      statuses: [
        unauthS.statusCode,
        nonAdmS.statusCode,
        badPriceS.statusCode,
        p1S.statusCode,
        p2S.statusCode,
        vS.statusCode,
        updS.statusCode,
        delS.statusCode,
      ],
      slugs: [p1S.body.slug, p2S.body.slug],
      defaultCurrency: p1S.body.currency,
      defaultStatus: p1S.body.status,
      updatedStatus: updS.body.status,
      updatedPrice: updS.body.price,
      variantName: vS.body.name,
      badPriceKey: badPriceS.body.errorKey,
    }),
  )
} else if (kind === 'room-type') {
  const errFields = roomType.validateCreateInput({
    propertyId: '',
    name: 'Suite',
    currency: 'USD',
    capacity: 2,
    baseRateCents: 10000,
    totalUnits: 5,
  })
  const errCap = roomType.validateCreateInput({
    propertyId: 'p1',
    name: 'Suite',
    currency: 'USD',
    capacity: 0,
    baseRateCents: 10000,
    totalUnits: 5,
  })
  const errRate = roomType.validateCreateInput({
    propertyId: 'p1',
    name: 'Suite',
    currency: 'USD',
    capacity: 2,
    baseRateCents: -1,
    totalUnits: 5,
  })
  const errUnits = roomType.validateCreateInput({
    propertyId: 'p1',
    name: 'Suite',
    currency: 'USD',
    capacity: 2,
    baseRateCents: 10000,
    totalUnits: -1,
  })
  const { req: unauthR, res: unauthS } = makeReqRes({ body: {} })
  await roomType.create(unauthR, unauthS)
  const { req: nonAdmR, res: nonAdmS } = makeReqRes({ body: {}, session: { userId: 'u1' } })
  await roomType.create(nonAdmR, nonAdmS)
  const { req: crR, res: crS } = makeReqRes({
    body: {
      propertyId: 'prop1',
      name: 'King Suite',
      capacity: 2,
      baseRateCents: 25000,
      currency: 'USD',
      amenities: ['wifi', 'pool'],
      photos: ['a.jpg'],
      totalUnits: 4,
      metadata: { floor: 3 },
    },
    session: { userId: 'a1', isAdmin: true },
  })
  await roomType.create(crR, crS)
  const { req: upR, res: upS } = makeReqRes({
    params: { id: crS.body.id },
    body: { baseRateCents: 27500, active: false },
    session: { userId: 'a1', isAdmin: true },
  })
  await roomType.update(upR, upS)
  console.log(
    JSON.stringify({
      validationErrors: [errFields, errCap, errRate, errUnits],
      statuses: [unauthS.statusCode, nonAdmS.statusCode, crS.statusCode, upS.statusCode],
      amenities: crS.body.amenities,
      floor: crS.body.metadata.floor,
      updatedRate: upS.body.baseRateCents,
      updatedActive: upS.body.active,
    }),
  )
} else if (kind === 'tag') {
  tag.clearTagOwnershipResolvers()
  const { req: nonAdmR, res: nonAdmS } = makeReqRes({
    body: { name: 'News' },
    session: { userId: 'u1' },
  })
  await tag.create(nonAdmR, nonAdmS)
  const { req: t1R, res: t1S } = makeReqRes({
    body: { name: 'Tech News', color: '#00f' },
    session: { userId: 'a1', isAdmin: true },
  })
  await tag.create(t1R, t1S)
  const { req: t2R, res: t2S } = makeReqRes({
    body: { name: 'Tech News' },
    session: { userId: 'a1', isAdmin: true },
  })
  await tag.create(t2R, t2S)
  const { req: closedR, res: closedS } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1' },
    body: { tagId: t1S.body.id },
    session: { userId: 'u1' },
  })
  await tag.addTag(closedR, closedS)
  tag.registerTagOwnershipResolver(
    'posts',
    ({ resourceId, userId }) => resourceId === 'p1' && userId === 'u1',
  )
  const { req: add1R, res: add1S } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1' },
    body: { tagId: t1S.body.id },
    session: { userId: 'u1' },
  })
  await tag.addTag(add1R, add1S)
  const { req: addDupR, res: addDupS } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1' },
    body: { tagId: t1S.body.id },
    session: { userId: 'u1' },
  })
  await tag.addTag(addDupR, addDupS)
  const { req: addOtherR, res: addOtherS } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1' },
    body: { tagId: t1S.body.id },
    session: { userId: 'u2' },
  })
  await tag.addTag(addOtherR, addOtherS)
  const { req: remOkR, res: remOkS } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1', tagId: t1S.body.id },
    session: { userId: 'u1' },
  })
  await tag.removeTag(remOkR, remOkS)
  const { req: remMissR, res: remMissS } = makeReqRes({
    params: { resourceType: 'posts', resourceId: 'p1', tagId: t1S.body.id },
    session: { userId: 'u1' },
  })
  await tag.removeTag(remMissR, remMissS)
  console.log(
    JSON.stringify({
      statuses: [
        nonAdmS.statusCode,
        t1S.statusCode,
        t2S.statusCode,
        closedS.statusCode,
        add1S.statusCode,
        addDupS.statusCode,
        addOtherS.statusCode,
        remOkS.statusCode,
        remMissS.statusCode,
      ],
      slugs: [t1S.body.slug, t2S.body.slug],
      remMissKey: remMissS.body.errorKey,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
