import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { setPool, setStore, getStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'
import * as booking from '@molecule/api-resource-booking'
import * as cart from '@molecule/api-resource-cart'
import * as inventory from '@molecule/api-resource-inventory'
import * as invoice from '@molecule/api-resource-invoice'
import * as journalEntry from '@molecule/api-resource-journal-entry'
import * as grade from '@molecule/api-resource-grade'

const __dirname = dirname(fileURLToPath(import.meta.url))
const target = process.argv[2]

async function execDdl(pool, pkgDir, files) {
  for (const file of files) {
    const raw = readFileSync(
      join(__dirname, 'node_modules', '@molecule', pkgDir, 'src', '__setup__', file),
      'utf8',
    ).replace(/^--.*$/gm, '')
    const translated = translateDdlToSqlite(raw)
    for (const stmt of translated
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (/^ALTER\s+TABLE/i.test(stmt)) continue
      await pool.query(stmt)
    }
  }
}

function makeMockRes(session = null) {
  const rec = { status: 200, body: undefined, headers: {}, rawBody: null }
  const sess = typeof session === 'string' ? { userId: session } : session
  const res = {
    locals: sess ? { session: sess } : {},
    status(code) {
      rec.status = code
      return this
    },
    setHeader(k, v) {
      rec.headers[k] = v
      return this
    },
    json(data) {
      rec.body = data
      return this
    },
    end(data) {
      if (data !== undefined) rec.rawBody = String(data)
    },
  }
  return { res, rec }
}

async function runRouter(
  router,
  method,
  path,
  { body = {}, query = {}, params = {}, session = null } = {},
) {
  const m = method.toLowerCase()
  const layer = router.stack.find((s) => s.route && s.route.methods[m] && s.route.path === path)
  if (!layer) throw new Error(`Route not found: ${method} ${path}`)
  const req = { method: m.toUpperCase(), path, body, query, params }
  const { res, rec } = makeMockRes(session)
  for (const h of layer.route.stack) {
    let proceed = false
    await h.handle(req, res, (err) => {
      if (err) throw err
      proceed = true
    })
    if (!proceed) break
  }
  return rec
}

async function runBooking() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-booking', ['bookings.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const call = async (fn, req, userId = null) => {
    const { res, rec } = makeMockRes(userId)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const unauth = await call(booking.book, { body: {} }, null)
  const badDate = await call(
    booking.book,
    { body: { resourceType: 'room', resourceId: 'r1', startTime: '2026-02-31', duration: 60 } },
    u1,
  )
  const badDur = await call(
    booking.book,
    {
      body: {
        resourceType: 'room',
        resourceId: 'r1',
        startTime: '2026-07-10T10:00:00.000Z',
        duration: 0,
      },
    },
    u1,
  )

  const b1 = await call(
    booking.book,
    {
      body: {
        resourceType: 'room',
        resourceId: 'r1',
        startTime: '2026-07-10T10:00:00.000Z',
        duration: 60,
        notes: 'Standup',
        metadata: { team: 'core' },
      },
    },
    u1,
  )
  const conflict = await call(
    booking.book,
    {
      body: {
        resourceType: 'room',
        resourceId: 'r1',
        startTime: '2026-07-10T10:30:00.000Z',
        duration: 60,
      },
    },
    u2,
  )
  const availBusy = await call(
    booking.checkAvailability,
    {
      params: { resourceType: 'room', resourceId: 'r1' },
      query: { date: '2026-07-10', duration: '60' },
    },
    u1,
  )

  const getOther = await call(booking.getById, { params: { id: b1.body.id } }, u2)
  const completeTooEarly = await call(booking.complete, { params: { id: b1.body.id } }, u1)
  const confirmed = await call(booking.confirm, { params: { id: b1.body.id } }, u1)
  const rescheduled = await call(
    booking.reschedule,
    {
      params: { id: b1.body.id },
      body: { startTime: '2026-07-10T12:00:00.000Z', duration: 60 },
    },
    u1,
  )
  const completed = await call(booking.complete, { params: { id: b1.body.id } }, u1)
  const cancelCompleted = await call(
    booking.cancel,
    { params: { id: b1.body.id }, body: { reason: 'late' } },
    u1,
  )

  const b2 = await call(
    booking.book,
    {
      body: {
        resourceType: 'room',
        resourceId: 'r1',
        startTime: '2026-07-10T10:00:00.000Z',
        duration: 60,
      },
    },
    u1,
  )
  const cancelled = await call(
    booking.cancel,
    { params: { id: b2.body.id }, body: { reason: 'changed plans' } },
    u1,
  )
  const rebookFreed = await call(
    booking.book,
    {
      body: {
        resourceType: 'room',
        resourceId: 'r1',
        startTime: '2026-07-10T10:00:00.000Z',
        duration: 60,
      },
    },
    u2,
  )
  const listU1 = await call(booking.getBookings, { query: {} }, u1)
  const listU1Cancelled = await call(booking.getBookings, { query: { status: 'cancelled' } }, u1)

  await pool.end()
  return {
    unauth: { status: unauth.status, errorKey: unauth.body.errorKey },
    badDate: { status: badDate.status, errorKey: badDate.body.errorKey },
    badDur: { status: badDur.status, errorKey: badDur.body.errorKey },
    b1: {
      status: b1.status,
      state: b1.body.status,
      endTime: b1.body.endTime,
      metadata: b1.body.metadata,
    },
    conflict: { status: conflict.status, errorKey: conflict.body.errorKey },
    avail10Hour: availBusy.body.find((s) => s.startTime === '2026-07-10T10:00:00.000Z')?.available,
    avail11Hour: availBusy.body.find((s) => s.startTime === '2026-07-10T11:00:00.000Z')?.available,
    availSlotCount: availBusy.body.length,
    getOther: { status: getOther.status, errorKey: getOther.body.errorKey },
    completeTooEarly: { status: completeTooEarly.status, errorKey: completeTooEarly.body.errorKey },
    confirmedStatus: confirmed.body.status,
    rescheduledTimes: [rescheduled.body.startTime, rescheduled.body.endTime],
    completedStatus: completed.body.status,
    cancelCompleted: { status: cancelCompleted.status, errorKey: cancelCompleted.body.errorKey },
    cancelledReason: cancelled.body.metadata?.cancellationReason,
    rebookFreedStatus: rebookFreed.status,
    listU1Total: listU1.body.total,
    listU1CancelledTotal: listU1Cancelled.body.total,
  }
}

async function runCart() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-cart', ['cart_coupons.sql', 'carts.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  await getStore().create('coupons', {
    code: 'SAVE15',
    type: 'percentage',
    value: 15,
    active: true,
  })
  await getStore().create('coupons', { code: 'FLAT50', type: 'fixed', value: 50, active: true })
  await getStore().create('coupons', { code: 'EXPIRED', type: 'fixed', value: 5, active: false })

  const call = async (fn, req, userId = null) => {
    const { res, rec } = makeMockRes(userId)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const unauth = await call(cart.getCart, {}, null)
  const summaryEmpty = await call(cart.getCartSummary, {}, u1)
  const badPrice = await call(
    cart.addItem,
    { body: { productId: 'p1', name: 'Mug', price: -1, quantity: 1 } },
    u1,
  )
  const badQty = await call(
    cart.addItem,
    { body: { productId: 'p1', name: 'Mug', price: 10, quantity: 0 } },
    u1,
  )

  const add1 = await call(
    cart.addItem,
    { body: { productId: 'p1', name: 'Mug', price: 19.995, quantity: 2 } },
    u1,
  )
  const addMerge = await call(
    cart.addItem,
    { body: { productId: 'p1', name: 'Mug', price: 19.995, quantity: 1 } },
    u1,
  )
  const add2 = await call(
    cart.addItem,
    { body: { productId: 'p2', variantId: 'lg', name: 'Shirt', price: 12.5, quantity: 1 } },
    u1,
  )

  const item1Id = add2.body.items[0].id
  const otherUpd = await call(
    cart.updateQuantity,
    { params: { itemId: item1Id }, body: { quantity: 5 } },
    u2,
  )
  const updQty = await call(
    cart.updateQuantity,
    { params: { itemId: item1Id }, body: { quantity: 2 } },
    u1,
  )

  const badCoupon = await call(cart.applyCoupon, { body: { code: 'EXPIRED' } }, u1)
  const pctCoupon = await call(cart.applyCoupon, { body: { code: 'SAVE15' } }, u1)
  const summaryWithCoupon = await call(cart.getCartSummary, {}, u1)
  const fixedClamp = await call(cart.applyCoupon, { body: { code: 'FLAT50' } }, u1)
  const removedCoupon = await call(cart.removeCoupon, {}, u1)
  const removedItem = await call(cart.removeItem, { params: { itemId: item1Id } }, u1)
  const cleared = await call(cart.clearCart, {}, u1)
  const afterClear = await call(cart.getCart, {}, u1)

  await pool.end()
  return {
    unauth: { status: unauth.status, errorKey: unauth.body.errorKey },
    summaryEmpty: summaryEmpty.body,
    badPrice: { status: badPrice.status, errorKey: badPrice.body.errorKey },
    badQty: { status: badQty.status, errorKey: badQty.body.errorKey },
    add1Totals: [add1.status, add1.body.items[0].price, add1.body.subtotal],
    mergeCheck: [
      addMerge.body.items.length,
      addMerge.body.items[0].quantity,
      addMerge.body.subtotal,
    ],
    twoItemsTotals: [add2.body.items.length, add2.body.subtotal, add2.body.total],
    otherUpd: { status: otherUpd.status, errorKey: otherUpd.body.errorKey },
    updQtyTotals: [updQty.body.subtotal, updQty.body.total],
    badCoupon: { status: badCoupon.status, errorKey: badCoupon.body.errorKey },
    pctCoupon: [pctCoupon.body.subtotal, pctCoupon.body.discount, pctCoupon.body.total],
    summaryWithCoupon: summaryWithCoupon.body,
    fixedClamp: [fixedClamp.body.subtotal, fixedClamp.body.discount, fixedClamp.body.total],
    removedCoupon: [removedCoupon.body.discount, removedCoupon.body.total],
    removedItemCount: removedItem.body.items.length,
    clearedStatus: cleared.status,
    afterClearEmpty: afterClear.body.items.length === 0 && afterClear.body.total === 0,
  }
}

async function runInventory() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-inventory', ['inventory.sql'])

  const u1 = { userId: '11111111-1234-4234-8234-111111111111' }
  const u2 = { userId: '22222222-1234-4234-8234-222222222222' }
  const admin = { userId: '33333333-1234-4234-8234-333333333333', role: 'admin' }

  const call = async (fn, req, session = null) => {
    const { res, rec } = makeMockRes(session)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const updateNonAdmin = await call(
    inventory.updateStock,
    { params: { productId: 'sku-1' }, body: { type: 'set', quantity: 20 } },
    u1,
  )
  const setStock = await call(
    inventory.updateStock,
    { params: { productId: 'sku-1' }, body: { type: 'set', quantity: 15, reason: 'initial' } },
    admin,
  )
  const addStock = await call(
    inventory.updateStock,
    { params: { productId: 'sku-1' }, body: { type: 'add', quantity: 5 } },
    admin,
  )
  const getStockOk = await call(inventory.getStock, { params: { productId: 'sku-1' } }, u1)

  const res1 = await call(
    inventory.reserve,
    { params: { productId: 'sku-1' }, body: { quantity: 12, orderId: 'ord-1' } },
    u1,
  )
  const resTooMany = await call(
    inventory.reserve,
    { params: { productId: 'sku-1' }, body: { quantity: 10, orderId: 'ord-2' } },
    u2,
  )
  const removeBelowRes = await call(
    inventory.updateStock,
    { params: { productId: 'sku-1' }, body: { type: 'remove', quantity: 10 } },
    admin,
  )
  const alertsNow = await call(inventory.getAlerts, {}, u1)

  const releaseOther = await call(
    inventory.release,
    { params: { reservationId: res1.body.id } },
    u2,
  )
  const confirmOwner = await call(
    inventory.confirm,
    { params: { reservationId: res1.body.id } },
    u1,
  )
  const afterConfirm = await call(inventory.getStock, { params: { productId: 'sku-1' } }, u1)

  const res2 = await call(
    inventory.reserve,
    { params: { productId: 'sku-1' }, body: { quantity: 3, orderId: 'ord-3' } },
    u2,
  )
  const releaseAdmin = await call(
    inventory.release,
    { params: { reservationId: res2.body.id } },
    admin,
  )
  const afterRelease = await call(inventory.getStock, { params: { productId: 'sku-1' } }, u1)

  const bulk = await call(
    inventory.bulkUpdate,
    {
      body: {
        adjustments: [
          { productId: 'sku-2', type: 'set', quantity: 4 },
          { productId: 'sku-bad', type: 'set', quantity: -5 },
        ],
      },
    },
    admin,
  )
  const movements = await call(
    inventory.getMovements,
    { params: { productId: 'sku-1' }, query: { page: '1', limit: '20' } },
    u1,
  )

  await pool.end()
  return {
    updateNonAdmin: { status: updateNonAdmin.status, errorKey: updateNonAdmin.body.errorKey },
    setStock: setStock.body,
    addStock: addStock.body,
    getStockOk: getStockOk.body,
    res1Status: res1.status,
    resTooMany: { status: resTooMany.status, errorKey: resTooMany.body.errorKey },
    removeBelowRes: { status: removeBelowRes.status, errorKey: removeBelowRes.body.errorKey },
    alertsCount: alertsNow.body.length,
    alertsFirst: alertsNow.body[0],
    releaseOther: { status: releaseOther.status, errorKey: releaseOther.body.errorKey },
    confirmOwnerStatus: confirmOwner.status,
    afterConfirm: afterConfirm.body,
    releaseAdminStatus: releaseAdmin.status,
    afterRelease: afterRelease.body,
    bulkSummary: {
      total: bulk.body.total,
      succeeded: bulk.body.succeeded,
      failed: bulk.body.failed,
      err1: bulk.body.results[1].error,
    },
    movementsTotal: movements.body.total,
    movementTypes: movements.body.data.map((m) => [m.type, m.quantity]).sort(),
  }
}

async function runInvoice() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-invoice', ['invoices.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const router = invoice.createInvoiceRouter()

  const totalsCheck = invoice.computeTotals(
    [
      { description: 'Consulting', quantity: 10, unit_price: 250 },
      { description: 'Hosting', quantity: 3, unit_price: 19.99 },
    ],
    8.5,
  )

  const unauth = await runRouter(router, 'get', '/', { session: null })
  const inv1 = await runRouter(router, 'post', '/', {
    body: {
      client_id: 'acme-co',
      items: [{ description: 'Consulting', quantity: 10, unit_price: 250 }],
      tax_rate: 8.5,
      due_date: '2026-12-31',
      notes: 'Net 30',
    },
    session: u1,
  })
  const inv2 = await runRouter(router, 'post', '/', {
    body: { client_id: 'beta-co', items: [{ description: 'Audit', quantity: 1, unit_price: 100 }] },
    session: u1,
  })

  const readOther = await runRouter(router, 'get', '/:id', {
    params: { id: inv1.body.id },
    session: u2,
  })
  const partialPay = await runRouter(router, 'post', '/:id/payment', {
    params: { id: inv1.body.id },
    body: { amount: 1000 },
    session: u1,
  })
  const finalPay = await runRouter(router, 'post', '/:id/payment', {
    params: { id: inv1.body.id },
    body: { amount: 1712.5 },
    session: u1,
  })
  const updItems = await runRouter(router, 'put', '/:id', {
    params: { id: inv2.body.id },
    body: {
      items: [{ description: 'Audit', quantity: 2, unit_price: 100 }],
      tax_rate: 10,
      status: 'sent',
    },
    session: u1,
  })
  const listU1 = await runRouter(router, 'get', '/', { session: u1 })
  const delOther = await runRouter(router, 'delete', '/:id', {
    params: { id: inv2.body.id },
    session: u2,
  })
  const delOwner = await runRouter(router, 'delete', '/:id', {
    params: { id: inv2.body.id },
    session: u1,
  })

  await pool.end()
  return {
    totalsCheck,
    unauthStatus: unauth.status,
    inv1Money: [
      inv1.body.status,
      inv1.body.subtotal,
      inv1.body.tax_amount,
      inv1.body.total,
      inv1.body.due_date,
    ],
    numbers: [inv1.body.number, inv2.body.number],
    readOtherStatus: readOther.status,
    partialPay: [
      partialPay.body.status,
      partialPay.body.amount_paid,
      partialPay.body.paid_at === null,
    ],
    finalPay: [finalPay.body.status, finalPay.body.amount_paid, finalPay.body.paid_at !== null],
    updItems: [
      updItems.body.status,
      updItems.body.subtotal,
      updItems.body.tax_amount,
      updItems.body.total,
    ],
    listU1Total: listU1.body.total,
    delStatuses: [delOther.status, delOwner.status],
  }
}

async function runJournalEntry() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-journal-entry', ['journal_entries.sql'])

  const u1 = '11111111-1234-4234-8234-111111111111'
  const u2 = '22222222-1234-4234-8234-222222222222'
  const router = journalEntry.createJournalEntryRouter()

  const today = new Date()
  const day0 = today.toISOString()
  const day1 = new Date(today.getTime() - 86400_000).toISOString()
  const day2 = new Date(today.getTime() - 2 * 86400_000).toISOString()

  const unauth = await runRouter(router, 'get', '/entries', { session: null })
  const e1 = await runRouter(router, 'post', '/entries', {
    body: {
      title: 'Day 1',
      body: 'Felt   great today with   friends',
      mood: 'radiant',
      tags: ['gratitude', 'friends'],
      written_at: day0,
    },
    session: u1,
  })
  const e2 = await runRouter(router, 'post', '/entries', {
    body: {
      title: 'Yesterday',
      body: 'Quiet walk, "calm" evening',
      mood: 'good',
      tags: ['walk'],
      written_at: day1,
    },
    session: u1,
  })
  const e3 = await runRouter(router, 'post', '/entries', {
    body: { title: 'Two days ago', body: 'Reading book', written_at: day2 },
    session: u1,
  })

  const readOther = await runRouter(router, 'get', '/entries/:id', {
    params: { id: e1.body.id },
    session: u2,
  })
  const upd = await runRouter(router, 'put', '/entries/:id', {
    params: { id: e1.body.id },
    body: {
      title: 'Day 1 Updated',
      body: 'Updated four words here',
      mood: 'low',
      tags: ['updated'],
    },
    session: u1,
  })
  const streak = await runRouter(router, 'get', '/streak', { session: u1 })
  const badExport = await runRouter(router, 'get', '/export/:format', {
    params: { format: 'xml' },
    session: u1,
  })
  const csvExport = await runRouter(router, 'get', '/export/:format', {
    params: { format: 'csv' },
    session: u1,
  })
  const txtExport = await runRouter(router, 'get', '/export/:format', {
    params: { format: 'txt' },
    session: u1,
  })
  const listU1 = await runRouter(router, 'get', '/entries', { session: u1 })
  const delOther = await runRouter(router, 'delete', '/entries/:id', {
    params: { id: e3.body.id },
    session: u2,
  })
  const delOwner = await runRouter(router, 'delete', '/entries/:id', {
    params: { id: e3.body.id },
    session: u1,
  })
  const streakAfterDel = await runRouter(router, 'get', '/streak', { session: u1 })

  await pool.end()
  return {
    helpers: {
      levels: [0, 1, 2, 3, 4, 5, 9].map((s) => journalEntry.levelByScore(s)),
      norm: [null, 1, 3, 5].map((s) => journalEntry.normalizeScore(s)),
    },
    unauthStatus: unauth.status,
    e1Shape: [e1.status, e1.body.mood, e1.body.word_count, e1.body.preview, e1.body.tags],
    readOtherStatus: readOther.status,
    updShape: [upd.body.title, upd.body.mood, upd.body.word_count, upd.body.tags],
    streak: streak.body.streak,
    badExport: { status: badExport.status, error: badExport.body.error },
    csvHeader: csvExport.rawBody.split('\n')[0],
    csvHasEscapedQuote: csvExport.rawBody.includes('""calm""'),
    txtHasHeader: txtExport.rawBody.startsWith('Journal export — '),
    listCount: listU1.body.length,
    delStatuses: [delOther.status, delOwner.status],
    streakAfterDel: streakAfterDel.body.streak,
  }
}

async function runGrade() {
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await execDdl(pool, 'api-resource-grade', ['grades.sql'])

  const s1 = { userId: '11111111-1234-4234-8234-111111111111' }
  const s2 = { userId: '22222222-1234-4234-8234-222222222222' }
  const admin = { userId: '33333333-1234-4234-8234-333333333333', isAdmin: true }
  const enr1 = 'aaaa1111-1234-4234-8234-111111111111'
  const enr2 = 'aaaa2222-1234-4234-8234-111111111111'
  const c1 = 'cccc1111-1234-4234-8234-111111111111'
  const c2 = 'cccc2222-1234-4234-8234-111111111111'
  const a1 = 'dddd1111-1234-4234-8234-111111111111'
  const a2 = 'dddd2222-1234-4234-8234-111111111111'

  const call = async (fn, req, session = null) => {
    const { res, rec } = makeMockRes(session)
    await fn({ params: {}, query: {}, body: {}, ...req }, res)
    return rec
  }

  const createNonAdmin = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a1,
        userId: s1.userId,
        courseId: c1,
        scorePoints: 90,
        maxPoints: 100,
      },
    },
    s1,
  )
  const createOutOfRange = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a1,
        userId: s1.userId,
        courseId: c1,
        scorePoints: 105,
        maxPoints: 100,
      },
    },
    admin,
  )

  const g1 = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a1,
        userId: s1.userId,
        courseId: c1,
        scorePoints: 95,
        maxPoints: 100,
        scale: grade.defaultGradeScale,
      },
    },
    admin,
  )
  const gDup = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a1,
        userId: s1.userId,
        courseId: c1,
        scorePoints: 80,
        maxPoints: 100,
      },
    },
    admin,
  )
  const gWrongStudent = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a2,
        userId: s2.userId,
        courseId: c1,
        scorePoints: 80,
        maxPoints: 100,
      },
    },
    admin,
  )
  const g2 = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr1,
        assignmentId: a2,
        userId: s1.userId,
        courseId: c1,
        scorePoints: 45,
        maxPoints: 50,
        scale: grade.defaultGradeScale,
      },
    },
    admin,
  )
  const g3 = await call(
    grade.create,
    {
      body: {
        enrollmentId: enr2,
        assignmentId: a1,
        userId: s1.userId,
        courseId: c2,
        scorePoints: 85,
        maxPoints: 100,
        scale: grade.defaultGradeScale,
      },
    },
    admin,
  )

  // Weighted course avg for enr1: (95 + 45) / (100 + 50) = 140/150 = 93.333...% -> 'A' (4.0)
  // Course c2: 85/100 = 85% -> 'B' (3.0) -> GPA = (4.0 + 3.0) / 2 = 3.5
  const avgSelf = await call(grade.courseAverage, { params: { enrollmentId: enr1 }, query: {} }, s1)
  const avgRaw = await call(
    grade.courseAverage,
    { params: { enrollmentId: enr1 }, query: { scale: 'raw' } },
    s1,
  )
  const avgOther = await call(
    grade.courseAverage,
    { params: { enrollmentId: enr1 }, query: {} },
    s2,
  )

  const gpaSelf = await call(grade.gpa, { params: { userId: s1.userId } }, s1)
  const gpaOther = await call(grade.gpa, { params: { userId: s1.userId } }, s2)
  const transcriptSelf = await call(
    grade.transcript,
    { params: { userId: s1.userId }, query: {} },
    s1,
  )

  const listS2ForS1 = await call(grade.list, { query: { userId: s1.userId } }, s2)
  const readOther = await call(grade.read, { params: { id: g1.body.id } }, s2)
  const updGrade = await call(
    grade.update,
    {
      params: { id: g3.body.id },
      body: { scorePoints: 75, scale: grade.defaultGradeScale },
    },
    admin,
  )
  const delNonAdmin = await call(grade.del, { params: { id: g2.body.id } }, s1)
  const delAdmin = await call(grade.del, { params: { id: g2.body.id } }, admin)

  await pool.end()
  return {
    createNonAdmin: { status: createNonAdmin.status, errorKey: createNonAdmin.body.errorKey },
    createOutOfRange: { status: createOutOfRange.status, errorKey: createOutOfRange.body.errorKey },
    g1Letter: g1.body.letter,
    gDup: { status: gDup.status, errorKey: gDup.body.errorKey },
    gWrongStudent: { status: gWrongStudent.status, errorKey: gWrongStudent.body.errorKey },
    avgSelf: {
      earnedPoints: avgSelf.body.earnedPoints,
      possiblePoints: avgSelf.body.possiblePoints,
      letter: avgSelf.body.letter,
      gradeCount: avgSelf.body.gradeCount,
    },
    avgRawLetter: avgRaw.body.letter,
    avgOther: { status: avgOther.status, errorKey: avgOther.body.errorKey },
    gpaSelf: gpaSelf.body,
    gpaOther: { status: gpaOther.status, errorKey: gpaOther.body.errorKey },
    transcriptGpa: transcriptSelf.body.gpa,
    transcriptLineCount: transcriptSelf.body.lines.length,
    listS2ForceScopedCount: listS2ForS1.body.data.length,
    readOther: { status: readOther.status, errorKey: readOther.body.errorKey },
    updLetter: updGrade.body.letter,
    delStatuses: [delNonAdmin.status, delAdmin.status],
  }
}

const runners = {
  'resource-booking': runBooking,
  'resource-cart': runCart,
  'resource-inventory': runInventory,
  'resource-invoice': runInvoice,
  'resource-journal-entry': runJournalEntry,
  'resource-grade': runGrade,
}

const fn = runners[target]
if (!fn) {
  console.error(`Unknown target: ${target}`)
  process.exit(1)
}
console.log(JSON.stringify(await fn()))
