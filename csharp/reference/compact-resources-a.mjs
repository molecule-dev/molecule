import { text as readStdin } from 'node:stream/consumers'
import { setPool, setStore } from '@molecule/api-database'
import * as payment from '@molecule/api-resource-payment'
import * as featureFlag from '@molecule/api-resource-feature-flag'
import * as readings from '@molecule/api-resource-readings'
import * as eventType from '@molecule/api-resource-event-type'
import * as meeting from '@molecule/api-resource-meeting'

const kind = process.argv[2] ?? (await readStdin(process.stdin)).trim()

function createMemoryStore() {
  const tables = new Map()
  let seq = 0
  const queries = []
  const uniquePayments = new Set()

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

  const store = {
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
      if (table === 'payments') {
        const key = `${data.platformKey}:${data.transactionId}`
        if (uniquePayments.has(key)) {
          const err = new Error('duplicate key value violates unique constraint')
          err.code = '23505'
          throw err
        }
        uniquePayments.add(key)
      }
      const now = new Date(1700000000000 + ++seq * 1000).toISOString()
      const row = {
        id: data.id ?? `${table}-${seq}`,
        createdAt: now,
        updatedAt: now,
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
    async deleteById(table, id) {
      const list = rows(table)
      const idx = list.findIndex((item) => item.id === id)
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

  const pool = {
    queries,
    async query(sql, params = []) {
      queries.push({ sql: sql.trim().replace(/\s+/g, ' '), params })
      if (sql.includes('FROM "payments"')) {
        return { rows: [{ userId: 'u1' }], rowCount: 1 }
      }
      if (sql.includes('FROM readings')) {
        return {
          rows: [
            {
              bucket_at: '2026-01-01T10:00:00.000Z',
              metric: 'temp',
              sensor_id: 's1',
              min: '20.5',
              max: '25.5',
              avg: '23',
              sum: '46',
              count: '2',
            },
          ],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  }

  return { store, pool }
}

const { store, pool } = createMemoryStore()
setStore(store)
setPool(pool)

if (kind === 'payment') {
  payment.planService.registerPlans({
    proMonthly: {
      planKey: 'proMonthly',
      platformKey: 'stripe',
      platformProductId: 'prod_pro',
      platformPriceIds: ['price_pro_m'],
      alias: 'monthly',
      period: 'month',
      price: '$19',
      title: 'Pro',
      description: 'Pro tier',
      capabilities: { premium: true },
    },
  })
  const foundByKey = payment.planService.findPlan('proMonthly')
  const foundByProduct = payment.planService.findPlanByProductId('prod_pro')
  const foundByPrice = payment.planService.findPlanByProductId('price_pro_m')
  const defaultPlan = payment.planService.getDefaultPlan()

  await payment.paymentRecordService.store({
    userId: 'u1',
    platformKey: 'stripe',
    transactionId: 'tx-1',
    productId: 'prod_pro',
    data: { customerId: 'cus_1' },
    receipt: 'rcpt-1',
  })
  let conflictMsg = ''
  try {
    await payment.paymentRecordService.store({
      userId: 'u2',
      platformKey: 'stripe',
      transactionId: 'tx-1',
      productId: 'prod_pro',
    })
  } catch (e) {
    conflictMsg = e.message
  }
  const byTx = await payment.paymentRecordService.findByTransaction('stripe', 'tx-1')
  const byCustomer = await payment.paymentRecordService.findByCustomerData(
    'stripe',
    'customerId',
    'cus_1',
  )
  const byUser = await payment.paymentRecordService.findByUserId('u1', 'stripe')
  await payment.paymentRecordService.deleteByUserId('u1')
  const byUserAfterDelete = await payment.paymentRecordService.findByUserId('u1', 'stripe')

  console.log(
    JSON.stringify({
      foundByKeyPlan: foundByKey?.planKey,
      foundByProductPlan: foundByProduct?.planKey,
      foundByPricePlan: foundByPrice?.planKey,
      defaultPlanKey: defaultPlan?.planKey,
      defaultPremium: defaultPlan?.capabilities?.premium,
      conflictMsg,
      byTxUserId: byTx?.userId,
      byCustomerUserId: byCustomer?.userId,
      byUserTxId: byUser?.transactionId,
      byUserAfterDelete,
      zeroPeriod: payment.getPeriodTime(''),
      monthPositive: payment.getPeriodTime('month') > 0,
      yearGreaterThanMonth: payment.getPeriodTime('year') > payment.getPeriodTime('month'),
    }),
  )
} else if (kind === 'feature-flag') {
  const f1 = await featureFlag.createFlagForUser('u1', {
    key: 'dark_mode',
    name: 'Dark Mode',
    environment: 'staging',
  })
  const f2 = await featureFlag.createFlagForUser('u1', {
    key: 'beta',
    name: 'Beta',
    project_id: 'p1',
  })
  const listed = await featureFlag.listFlagsForUser('u1', { environment: 'staging' })
  const otherUserRead = await featureFlag.getFlagForUser(f1.id, 'u2')
  const updated = await featureFlag.updateFlagForUser(f1.id, 'u1', {
    is_enabled: true,
    state: 'on',
    rollout_percentage: 50,
  })
  const rule = await featureFlag.addRuleToFlag(f1.id, 'u1', {
    attribute: 'plan',
    operator: 'eq',
    value: 'pro',
    serve_value: true,
    priority: 10,
  })
  const rules = await featureFlag.listRulesForFlag(f1.id, 'u1')
  const delRuleOther = await featureFlag.deleteRule(rule.id, f1.id, 'u2')
  const delRuleOk = await featureFlag.deleteRule(rule.id, f1.id, 'u1')
  const delFlagOk = await featureFlag.deleteFlagForUser(f2.id, 'u1')
  console.log(
    JSON.stringify({
      f1State: f1.state,
      f1Type: f1.flag_type,
      listedTotal: listed.total,
      otherUserRead,
      updatedState: updated?.state,
      updatedRollout: updated?.rollout_percentage,
      rulesCount: rules?.length,
      rulePriority: rules?.[0]?.priority,
      delRuleOther,
      delRuleOk,
      delFlagOk,
    }),
  )
} else if (kind === 'readings') {
  const r1 = await readings.ingestReading('u1', {
    sensor_id: 's1',
    metric: 'temp',
    value: 20.5,
    unit: 'C',
    recorded_at: '2026-01-01T10:00:00.000Z',
  })
  const bulkCount = await readings.ingestBulk('u1', [
    {
      sensor_id: 's1',
      metric: 'temp',
      value: 25.5,
      unit: 'C',
      recorded_at: '2026-01-01T10:05:00.000Z',
    },
    {
      sensor_id: 's2',
      metric: 'humidity',
      value: 60,
      unit: '%',
      recorded_at: '2026-01-01T10:10:00.000Z',
    },
  ])
  const rawFiltered = await readings.listRawReadings('u1', { sensor_id: 's1', metric: 'temp' })
  const agg = await readings.listAggregatedReadings('u1', {
    granularity: 'hour',
    sensor_id: 's1',
    metric: 'temp',
  })
  const total = await readings.countReadings('u1')
  console.log(
    JSON.stringify({
      r1Value: r1.value,
      bulkCount,
      rawFiltered,
      agg,
      total,
      aggSqlHasTrunc: pool.queries[0].sql.includes("date_trunc('hour', recorded_at)"),
    }),
  )
} else if (kind === 'event-type') {
  const et1 = await eventType.createEventTypeForOwner('host1', {
    name: '30 Min Chat',
    slug: 'chat-30',
    duration_minutes: 30,
    buffer_after_minutes: 15,
  })
  const et2 = await eventType.createEventTypeForOwner('host1', {
    name: 'Archived',
    slug: 'old',
    is_active: false,
  })
  const activeList = await eventType.listEventTypesForOwner('host1')
  const allList = await eventType.listEventTypesForOwner('host1', { include_inactive: true })
  const bySlug = await eventType.getEventTypeBySlug('chat-30')
  const inactiveBySlug = await eventType.getEventTypeBySlug('old')
  const rules = await eventType.setAvailabilityRulesForUser('host1', [
    { day_of_week: 1, start_minute: 540, end_minute: 675, timezone: 'UTC' },
  ])
  const slots = eventType.generateSlots({
    date: '2026-01-05', // Monday (day 1)
    durationMinutes: 30,
    bufferAfterMinutes: 15,
    rules,
  })
  const deleted = await eventType.deleteEventTypeForOwner(et2.id, 'host1')
  console.log(
    JSON.stringify({
      et1Duration: et1.duration_minutes,
      activeCount: activeList.length,
      allCount: allList.length,
      bySlugName: bySlug?.name,
      inactiveBySlug,
      rulesCount: rules.length,
      slots,
      deleted,
    }),
  )
} else if (kind === 'meeting') {
  const m1 = await meeting.createMeetingForOwner('u1', {
    title: 'Kickoff',
    scheduled_at: '2026-02-01T14:00:00.000Z',
  })
  const m2 = await meeting.createMeetingForOwner('u1', { title: 'Ad-hoc' })
  const updated = await meeting.updateMeetingForOwner(m1.id, 'u1', {
    started_at: '2026-02-01T14:00:00.000Z',
    ended_at: '2026-02-01T14:45:00.000Z',
    status: 'completed',
  })
  const listed = await meeting.listMeetingsForOwner('u1', { status: 'completed' })
  const item = await meeting.createActionItem(m1.id, 'u1', {
    description: 'Send recap',
    assignee: 'Alice',
    due_date: '2026-02-03',
  })
  const itemUpdated = await meeting.updateActionItem(item.id, m1.id, 'u1', { is_completed: true })
  const itemsOther = await meeting.listActionItems(m1.id, 'u2')
  const itemsOwner = await meeting.listActionItems(m1.id, 'u1')
  const delItem = await meeting.deleteActionItem(item.id, m1.id, 'u1')
  const delMeeting = await meeting.deleteMeetingForOwner(m2.id, 'u1')
  console.log(
    JSON.stringify({
      m1InitialStatus: m1.status,
      m2InitialStatus: m2.status,
      computedDurationSeconds: updated?.duration_seconds,
      completedTotal: listed.total,
      itemCompleted: itemUpdated?.is_completed,
      itemsOther,
      itemsOwnerCount: itemsOwner?.length,
      delItem,
      delMeeting,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
