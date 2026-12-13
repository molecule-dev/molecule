import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bond, unbond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const kind = process.argv[2]

const silentLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}
bond('logger', silentLogger)

async function applySetupSql(pool, pkgName) {
  const dir = join(__dirname, 'node_modules', '@molecule', pkgName, 'src', '__setup__')
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8')
    const translated = translateDdlToSqlite(raw)
    const stripped = translated
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n')
    for (const stmt of stripped.split(';')) {
      const sql = stmt.trim()
      if (!sql) continue
      try {
        await pool.query(sql)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already exists|duplicate column name/i.test(msg)) throw err
      }
    }
  }
}

async function invokeHandler(
  handler,
  { params = {}, body = {}, query = {}, session = undefined } = {},
) {
  const result = { status: 200, headers: {}, body: null }
  const req = { params, body, query, headers: {}, ip: '127.0.0.1' }
  const res = {
    locals: { session },
    setHeader(k, v) {
      result.headers[k] = String(v)
    },
    status(code) {
      result.status = code
      return this
    },
    json(data) {
      result.body = data
      return this
    },
    send(data) {
      result.body = data
      return this
    },
    end() {
      return this
    },
  }
  await handler(req, res)
  return result
}

async function runOrder() {
  const mod = await import('@molecule/api-resource-order')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-order')

  const buyerA = '11111111-1111-4111-8111-111111111111'
  const buyerB = '22222222-2222-4222-8222-222222222222'
  const merchant = '33333333-3333-4333-8333-333333333333'
  const out = {}

  out.unauth = await invokeHandler(mod.create, { body: {} })
  out.emptyItems = await invokeHandler(mod.create, {
    body: { items: [] },
    session: { userId: buyerA },
  })
  out.badItem = await invokeHandler(mod.create, {
    body: { items: [{ productId: 'p1', name: 'X', price: -5, quantity: 1 }] },
    session: { userId: buyerA },
  })
  out.badAmounts = await invokeHandler(mod.create, {
    body: { items: [{ productId: 'p1', name: 'X', price: 10, quantity: 1 }], discount: -1 },
    session: { userId: buyerA },
  })

  const created = await invokeHandler(mod.create, {
    body: {
      items: [
        { productId: 'p-1', name: 'Widget', price: 12.5, quantity: 2, variantId: 'v-1' },
        { productId: 'p-2', name: 'Gadget', price: 5, quantity: 3 },
      ],
      discount: 2,
      tax: 3.5,
      shipping: 4,
      shippingAddress: { line1: '1 Main', city: 'NYC', postalCode: '10001', country: 'US' },
      notes: 'Leave at door',
    },
    session: { userId: buyerA },
  })
  out.created = created
  const orderId = created.body.id

  out.listA = await invokeHandler(mod.list, {
    query: { page: '1', limit: '10' },
    session: { userId: buyerA },
  })
  out.listB = await invokeHandler(mod.list, { query: {}, session: { userId: buyerB } })
  out.readA = await invokeHandler(mod.read, {
    params: { id: orderId },
    session: { userId: buyerA },
  })
  out.readB = await invokeHandler(mod.read, {
    params: { id: orderId },
    session: { userId: buyerB },
  })
  out.readMissing = await invokeHandler(mod.read, {
    params: { id: '99999999-9999-4999-8999-999999999999' },
    session: { userId: buyerA },
  })

  out.invalidStatus = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'bogus' },
    session: { userId: buyerA },
  })
  out.buyerConfirmDenied = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'confirmed' },
    session: { userId: buyerA },
  })
  out.otherCancelDenied = await invokeHandler(mod.cancel, {
    params: { id: orderId },
    body: { reason: 'nope' },
    session: { userId: buyerB },
  })

  // Buyer self-cancel on a second pending order
  const pending2 = await invokeHandler(mod.create, {
    body: { items: [{ productId: 'p-3', name: 'Cable', price: 9.99, quantity: 1 }] },
    session: { userId: buyerA },
  })
  out.buyerCancel = await invokeHandler(mod.cancel, {
    params: { id: pending2.body.id },
    body: { reason: 'Changed mind' },
    session: { userId: buyerA },
  })
  out.cancelTwice = await invokeHandler(mod.cancel, {
    params: { id: pending2.body.id },
    body: {},
    session: { userId: buyerA },
  })

  // Register merchant authorizer & drive full lifecycle
  mod.setOrderMerchantAuthorizer((_row, uid) => uid === merchant)
  out.illegalJump = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'shipped' },
    session: { userId: merchant },
  })
  out.confirmed = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'confirmed', metadata: { by: 'ops' } },
    session: { userId: merchant },
  })
  out.buyerCancelConfirmedDenied = await invokeHandler(mod.cancel, {
    params: { id: orderId },
    body: {},
    session: { userId: buyerA },
  })
  out.processing = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'processing' },
    session: { userId: merchant },
  })
  out.shipped = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'shipped', metadata: { carrier: 'UPS' } },
    session: { userId: merchant },
  })
  out.refundShippedConflict = await invokeHandler(mod.refund, {
    params: { id: orderId },
    body: { amount: 10 },
    session: { userId: merchant },
  })
  out.delivered = await invokeHandler(mod.updateStatus, {
    params: { id: orderId },
    body: { status: 'delivered' },
    session: { userId: merchant },
  })
  out.refundBadAmount = await invokeHandler(mod.refund, {
    params: { id: orderId },
    body: { amount: 999 },
    session: { userId: merchant },
  })
  out.refunded = await invokeHandler(mod.refund, {
    params: { id: orderId },
    body: { amount: 10, reason: 'Damaged' },
    session: { userId: merchant },
  })
  out.history = await invokeHandler(mod.getHistory, {
    params: { id: orderId },
    session: { userId: buyerA },
  })

  // Catalog server-side re-pricing
  await pool.query(
    'CREATE TABLE products (id TEXT PRIMARY KEY, price NUMERIC(12,2), deletedAt TEXT)',
  )
  await pool.query(
    'CREATE TABLE product_variants (id TEXT PRIMARY KEY, productId TEXT, price NUMERIC(12,2))',
  )
  await pool.query(
    "INSERT INTO products (id, price, deletedAt) VALUES ('cat-1', 25.00, NULL), ('cat-del', 10.00, '2026-01-01T00:00:00Z')",
  )
  await pool.query(
    "INSERT INTO product_variants (id, productId, price) VALUES ('var-1', 'cat-1', 30.50)",
  )

  out.repriced = await invokeHandler(mod.create, {
    body: {
      items: [
        { productId: 'cat-1', name: 'Shirt', price: 0.01, quantity: 2 },
        { productId: 'cat-1', variantId: 'var-1', name: 'Shirt XL', price: 0.01, quantity: 1 },
      ],
    },
    session: { userId: buyerA },
  })
  out.deletedCatalogProduct = await invokeHandler(mod.create, {
    body: { items: [{ productId: 'cat-del', name: 'Gone', price: 10, quantity: 1 }] },
    session: { userId: buyerA },
  })

  mod.setOrderMerchantAuthorizer(null)
  await pool.end()
  return out
}

async function runPayment() {
  const mod = await import('@molecule/api-resource-payment')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-payment')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const out = {}

  out.defaultPlan = mod.planService.getDefaultPlan()
  out.stripeMonthly = mod.planService.findPlan('stripeMonthly')
  out.missingPlan = mod.planService.findPlan('nope')
  out.periodZero = mod.getPeriodTime('')
  out.periodMonthPositive = mod.getPeriodTime('month') > 25 * 86400 * 1000
  out.periodYearPositive = mod.getPeriodTime('year') >= 365 * 86400 * 1000
  out.resourceName = mod.resource.name
  out.tableName = mod.resource.tableName

  mod.planService.registerPlans({
    proMonthly: {
      planKey: 'proMonthly',
      platformKey: 'stripe',
      platformProductId: 'prod_pro',
      platformPriceIds: ['price_pro_m', 'price_pro_legacy'],
      alias: 'monthly',
      period: 'month',
      price: '$19',
      autoRenews: true,
      title: 'Pro Monthly',
      description: 'Pro tier',
      capabilities: { premium: true },
    },
    customWeird: {
      planKey: 'customWeird',
      platformKey: 'stripe',
      platformProductId: 'prod_weird',
      alias: 'weekly',
      period: 'week',
      price: '$3',
      title: 'Weird',
      description: 'Narrowed',
      capabilities: { premium: false },
    },
  })
  out.foundByProduct = mod.planService.findPlanByProductId('prod_pro')
  out.foundByPrice = mod.planService.findPlanByProductId('price_pro_legacy')
  out.foundEmpty = mod.planService.findPlanByProductId('')
  out.narrowedPlan = mod.planService.findPlan('customWeird')

  await mod.paymentRecordService.store({
    userId: userA,
    platformKey: 'stripe',
    transactionId: 'tx_100',
    productId: 'prod_pro',
    data: { customerId: 'cus_abc', plan: 'pro' },
    receipt: 'rcpt_1',
  })

  let conflictCaught = null
  try {
    await mod.paymentRecordService.store({
      userId: userB,
      platformKey: 'stripe',
      transactionId: 'tx_100',
      productId: 'prod_pro',
      data: { customerId: 'cus_xyz' },
    })
  } catch (err) {
    conflictCaught = {
      isConflict: err instanceof mod.PaymentRecordConflictError,
      name: err.name,
      platformKey: err.platformKey,
      transactionId: err.transactionId,
      message: err.message,
    }
  }
  out.conflictCaught = conflictCaught
  out.byTx = await mod.paymentRecordService.findByTransaction('stripe', 'tx_100')
  out.byTxMissing = await mod.paymentRecordService.findByTransaction('stripe', 'tx_missing')
  out.byUser = await mod.paymentRecordService.findByUserId(userA, 'stripe')
  out.byCustomer = await mod.paymentRecordService.findByCustomerData(
    'stripe',
    'customerId',
    'cus_abc',
  )

  await mod.paymentRecordService.deleteByUserId(userA)
  out.afterDelete = await mod.paymentRecordService.findByUserId(userA, 'stripe')

  await pool.end()
  return out
}

async function runPaymentMethod() {
  const mod = await import('@molecule/api-resource-payment-method')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-payment-method')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const out = {}

  out.unauth = await invokeHandler(mod.requestHandlerMap.listPaymentMethods, {})
  unbond('payments', 'stripe')
  out.noProvider = await invokeHandler(mod.requestHandlerMap.createSetupIntent, {
    session: { userId: userA },
  })

  const detached = []
  const pms = {
    pm_1: {
      id: 'pm_1',
      customerId: 'cus_a1',
      brand: 'visa',
      last4: '4242',
      expMonth: 12,
      expYear: 2029,
    },
    pm_2: {
      id: 'pm_2',
      customerId: 'cus_a1',
      brand: 'mastercard',
      last4: '5555',
      expMonth: 6,
      expYear: 2030,
    },
    pm_other: {
      id: 'pm_other',
      customerId: 'cus_b1',
      brand: 'amex',
      last4: '0005',
      expMonth: 1,
      expYear: 2028,
    },
  }
  bond('payments', 'stripe', {
    async createSetupIntent({ customerId, metadata }) {
      const cid = customerId ?? (metadata?.userId === userA ? 'cus_a1' : 'cus_b1')
      return { id: `seti_${cid}`, clientSecret: `secret_${cid}`, customerId: cid }
    },
    async getPaymentMethod(pmId) {
      return pms[pmId] ?? null
    },
    async detachPaymentMethod(pmId) {
      detached.push(pmId)
      return true
    },
  })

  out.setupIntent1 = await invokeHandler(mod.requestHandlerMap.createSetupIntent, {
    session: { userId: userA },
  })
  out.setupIntent2 = await invokeHandler(mod.requestHandlerMap.createSetupIntent, {
    session: { userId: userA },
  })
  const pm1 = await mod.attachPaymentMethod(userA, 'pm_1')
  out.pm1 = pm1
  out.pm1Idempotent = await mod.attachPaymentMethod(userA, 'pm_1')
  const pm2 = await mod.attachPaymentMethod(userA, 'pm_2')
  out.pm2 = pm2

  let wrongOwnerErr = null
  try {
    await mod.attachPaymentMethod(userA, 'pm_other')
  } catch (err) {
    wrongOwnerErr = { statusCode: err.statusCode, errorKey: err.errorKey }
  }
  out.wrongOwnerErr = wrongOwnerErr

  out.listBeforeDefault = await invokeHandler(mod.requestHandlerMap.listPaymentMethods, {
    session: { userId: userA },
  })
  out.promote = await invokeHandler(mod.requestHandlerMap.setDefaultPaymentMethod, {
    params: { id: pm2.id },
    session: { userId: userA },
  })
  out.listAfterDefault = await invokeHandler(mod.requestHandlerMap.listPaymentMethods, {
    session: { userId: userA },
  })
  out.crossUserDefault = await invokeHandler(mod.requestHandlerMap.setDefaultPaymentMethod, {
    params: { id: pm2.id },
    session: { userId: userB },
  })
  out.badUuidDefault = await invokeHandler(mod.requestHandlerMap.setDefaultPaymentMethod, {
    params: { id: 'not-a-uuid' },
    session: { userId: userA },
  })
  out.crossUserDelete = await invokeHandler(mod.requestHandlerMap.deletePaymentMethod, {
    params: { id: pm1.id },
    session: { userId: userB },
  })
  out.deleteOk = await invokeHandler(mod.requestHandlerMap.deletePaymentMethod, {
    params: { id: pm1.id },
    session: { userId: userA },
  })
  out.detached = detached
  out.listAfterDelete = await invokeHandler(mod.requestHandlerMap.listPaymentMethods, {
    session: { userId: userA },
  })

  unbond('payments', 'stripe')
  await pool.end()
  return out
}

async function runReview() {
  const mod = await import('@molecule/api-resource-review')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-review')

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const out = {}

  out.emptyRating = await invokeHandler(mod.averageRating, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
  })
  out.unauth = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 5, title: 'Great', body: 'Loved it' },
  })
  out.badRating = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 6, title: 'Too high', body: 'Bad' },
    session: { userId: userA },
  })
  out.floatRating = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 3.5, title: 'Half', body: 'Bad' },
    session: { userId: userA },
  })
  out.emptyTitle = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 4, title: '', body: 'Text' },
    session: { userId: userA },
  })

  const r1 = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 5, title: 'Amazing', body: 'Works great' },
    session: { userId: userA },
  })
  out.r1 = r1
  out.dupCreate = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 4, title: 'Second', body: 'Duplicate' },
    session: { userId: userA },
  })
  const r2 = await invokeHandler(mod.create, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    body: { rating: 2, title: 'Meh', body: 'Not great' },
    session: { userId: userB },
  })
  out.r2 = r2

  out.ratingTwo = await invokeHandler(mod.averageRating, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
  })
  out.listByRatingAsc = await invokeHandler(mod.list, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
    query: { sortBy: 'rating', sortDirection: 'asc', limit: '10', offset: '0' },
  })
  out.readR1 = await invokeHandler(mod.read, { params: { reviewId: r1.body.id } })
  out.readMissing = await invokeHandler(mod.read, {
    params: { reviewId: '00000000-0000-4000-8000-000000000000' },
  })

  out.otherUpdateDenied = await invokeHandler(mod.update, {
    params: { reviewId: r1.body.id },
    body: { rating: 1 },
    session: { userId: userB },
  })
  out.ownerUpdate = await invokeHandler(mod.update, {
    params: { reviewId: r1.body.id },
    body: { rating: 4, title: 'Very good' },
    session: { userId: userA },
  })
  out.ratingAfterUpdate = await invokeHandler(mod.averageRating, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
  })

  out.helpful1 = await invokeHandler(mod.helpful, {
    params: { reviewId: r1.body.id },
    session: { userId: userB },
  })
  out.helpfulDup = await invokeHandler(mod.helpful, {
    params: { reviewId: r1.body.id },
    session: { userId: userB },
  })
  out.helpful2 = await invokeHandler(mod.helpful, {
    params: { reviewId: r1.body.id },
    session: { userId: userA },
  })
  out.afterHelpful = await invokeHandler(mod.read, { params: { reviewId: r1.body.id } })

  out.otherDeleteDenied = await invokeHandler(mod.del, {
    params: { reviewId: r1.body.id },
    session: { userId: userB },
  })
  out.ownerDelete = await invokeHandler(mod.del, {
    params: { reviewId: r1.body.id },
    session: { userId: userA },
  })
  out.ratingAfterDelete = await invokeHandler(mod.averageRating, {
    params: { resourceType: 'product', resourceId: 'prod-1' },
  })

  await pool.end()
  return out
}

async function runRoomType() {
  const mod = await import('@molecule/api-resource-room-type')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-room-type')

  const user = { userId: '11111111-1111-4111-8111-111111111111' }
  const admin = { userId: '22222222-2222-4222-8222-222222222222', isAdmin: true }
  const mgr = { userId: '33333333-3333-4333-8333-333333333333', permissions: ['roomType:manage'] }
  const out = {}

  out.publicListEmpty = await invokeHandler(mod.list, { query: {} })
  out.readMissing = await invokeHandler(mod.read, { params: { id: 'missing' } })
  out.unauthCreate = await invokeHandler(mod.create, { body: {} })
  out.nonAdminCreate = await invokeHandler(mod.create, { body: {}, session: user })
  out.badFields = await invokeHandler(mod.create, { body: { name: 'King' }, session: admin })
  out.badCap = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-1',
      name: 'King',
      currency: 'USD',
      capacity: 0,
      baseRateCents: 10000,
      totalUnits: 5,
    },
    session: admin,
  })
  out.badRate = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-1',
      name: 'King',
      currency: 'USD',
      capacity: 2,
      baseRateCents: -1,
      totalUnits: 5,
    },
    session: admin,
  })
  out.badUnits = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-1',
      name: 'King',
      currency: 'USD',
      capacity: 2,
      baseRateCents: 10000,
      totalUnits: -1,
    },
    session: admin,
  })

  const rt1 = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-1',
      name: 'Deluxe King',
      description: 'Ocean view',
      capacity: 2,
      baseRateCents: 19900,
      currency: 'USD',
      amenities: ['wifi', 'balcony'],
      photos: ['https://example.com/1.jpg'],
      totalUnits: 10,
      metadata: { floor: 3 },
    },
    session: admin,
  })
  out.rt1 = rt1
  const rt2 = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-1',
      name: 'Family Suite',
      capacity: 6,
      baseRateCents: 35000,
      currency: 'USD',
      totalUnits: 3,
      active: false,
    },
    session: mgr,
  })
  out.rt2 = rt2
  const rt3 = await invokeHandler(mod.create, {
    body: {
      propertyId: 'prop-2',
      name: 'Studio',
      capacity: 4,
      baseRateCents: 15000,
      currency: 'EUR',
      totalUnits: 8,
    },
    session: admin,
  })
  out.rt3 = rt3

  out.listAll = await invokeHandler(mod.list, { query: {} })
  out.listProp1Active = await invokeHandler(mod.list, {
    query: { propertyId: 'prop-1', activeOnly: 'true' },
  })
  out.listMinCap4 = await invokeHandler(mod.list, { query: { minCapacity: '4' } })
  out.readRt1 = await invokeHandler(mod.read, { params: { id: rt1.body.id } })

  out.nonAdminUpdate = await invokeHandler(mod.update, {
    params: { id: rt1.body.id },
    body: { baseRateCents: 100 },
    session: user,
  })
  out.badUpdateRate = await invokeHandler(mod.update, {
    params: { id: rt1.body.id },
    body: { baseRateCents: -50 },
    session: admin,
  })
  out.updated = await invokeHandler(mod.update, {
    params: { id: rt1.body.id },
    body: { baseRateCents: 21500, totalUnits: 12, amenities: ['wifi', 'spa'] },
    session: admin,
  })
  out.nonAdminDelete = await invokeHandler(mod.del, {
    params: { id: rt2.body.id },
    session: user,
  })
  out.deleted = await invokeHandler(mod.del, {
    params: { id: rt2.body.id },
    session: admin,
  })
  out.deleteMissing = await invokeHandler(mod.del, {
    params: { id: rt2.body.id },
    session: admin,
  })

  // Also verify toRoomType directly on JSON-string row (SQLite's JSONB auto-parse
  // passes pre-parsed objects into room-type@1.0.9's JSON.parse-only helpers).
  out.toRoomTypeDirect = mod.toRoomType({
    id: 'rt-1',
    propertyId: 'prop-1',
    name: 'Deluxe King',
    description: 'Ocean view',
    capacity: 2,
    baseRateCents: 19900,
    currency: 'USD',
    amenities: JSON.stringify(['wifi', 'balcony']),
    photos: JSON.stringify(['https://example.com/1.jpg']),
    totalUnits: 10,
    active: true,
    metadata: JSON.stringify({ floor: 3 }),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })

  await pool.end()
  return out
}

async function runSubscriber() {
  const mod = await import('@molecule/api-resource-subscriber')
  const pool = createPool({ path: ':memory:' })
  setPool(pool)
  setStore(createStore(pool))
  await applySetupSql(pool, 'api-resource-subscriber')

  const user = { userId: '11111111-1111-4111-8111-111111111111' }
  const admin = { userId: '22222222-2222-4222-8222-222222222222', role: 'admin' }
  const out = {}

  out.unauthSub = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'email', address: 'a@example.com' },
  })
  out.nonAdminSub = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'email', address: 'a@example.com' },
    session: user,
  })
  out.badChannel = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'fax', address: '123' },
    session: admin,
  })
  out.badEmail = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'email', address: 'not-an-email' },
    session: admin,
  })
  out.badSms = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'sms', address: 'abc' },
    session: admin,
  })
  out.badWebhook = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'webhook', address: 'ftp://example.com' },
    session: admin,
  })

  const s1 = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: {
      channel: 'email',
      address: 'alice@example.com',
      topic: 'incidents',
      metadata: { locale: 'en' },
    },
    session: admin,
  })
  out.s1 = s1
  out.dupSub = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'email', address: 'alice@example.com', topic: 'incidents' },
    session: admin,
  })
  const s2 = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'sms', address: '+14155551234', topic: 'alerts' },
    session: admin,
  })
  out.s2 = s2
  const s3 = await invokeHandler(mod.requestHandlerMap.subscribe, {
    body: { channel: 'webhook', address: 'https://hooks.example.com/status' },
    session: admin,
  })
  out.s3 = s3

  out.confirmInvalid = await invokeHandler(mod.confirm, { params: { token: 'bogus-token' } })
  out.confirm1 = await invokeHandler(mod.confirm, { params: { token: s1.body.confirmToken } })
  out.confirmIdempotent = await invokeHandler(mod.confirm, {
    params: { token: s1.body.confirmToken },
  })

  out.unsubInvalid = await invokeHandler(mod.unsubscribe, { params: { token: 'bogus-unsub' } })
  out.unsub1 = await invokeHandler(mod.unsubscribe, { params: { token: s1.body.unsubscribeToken } })
  out.unsubIdempotent = await invokeHandler(mod.unsubscribe, {
    params: { token: s1.body.unsubscribeToken },
  })
  out.confirmAfterUnsub = await invokeHandler(mod.confirm, {
    params: { token: s1.body.confirmToken },
  })

  out.nonAdminList = await invokeHandler(mod.list, { query: {}, session: user })
  out.listBadChannel = await invokeHandler(mod.list, {
    query: { channel: 'pigeon' },
    session: admin,
  })
  out.listBadStatus = await invokeHandler(mod.list, {
    query: { status: 'deleted' },
    session: admin,
  })
  out.listAll = await invokeHandler(mod.list, { query: {}, session: admin })
  out.listFiltered = await invokeHandler(mod.list, {
    query: { channel: 'email', status: 'unsubscribed', topic: 'incidents' },
    session: admin,
  })
  out.readS1 = await invokeHandler(mod.read, {
    params: { id: s1.body.subscriber.id },
    session: admin,
  })
  out.readMissing = await invokeHandler(mod.read, { params: { id: 'missing' }, session: admin })
  out.delS2 = await invokeHandler(mod.del, {
    params: { id: s2.body.subscriber.id },
    session: admin,
  })
  out.delMissing = await invokeHandler(mod.del, {
    params: { id: s2.body.subscriber.id },
    session: admin,
  })

  await pool.end()
  return out
}

const runners = {
  order: runOrder,
  payment: runPayment,
  'payment-method': runPaymentMethod,
  review: runReview,
  'room-type': runRoomType,
  subscriber: runSubscriber,
}

if (!runners[kind]) {
  console.error(`Unknown kind: ${kind}`)
  process.exit(1)
}

const result = await runners[kind]()
console.log(JSON.stringify(result))
