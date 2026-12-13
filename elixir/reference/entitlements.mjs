import * as api from '@molecule/api-entitlements'
import { setStore } from '@molecule/api-database'
const tiers = {
  guest: { category: 'anonymous', limits: { items: 1 } },
  basic: { category: 'free', limits: { items: 5 } },
  subscription: { category: 'paid', limits: { items: 50 } },
}
const options = { tiers, defaultPlanKey: 'basic', categoryOrder: ['anonymous', 'free', 'paid'] }
const failures = []
for (const f of [
  () => api.getProvider(),
  () => api.defineTiers({ ...options, defaultPlanKey: 'bad' }),
  () => api.defineTiers({ ...options, categoryOrder: ['anonymous', 'paid'] }),
]) {
  try {
    f()
  } catch (e) {
    failures.push(e.message)
  }
}
const reg = api.defineTiers(options)
api.setProvider(reg)
const users = {
  guest: { isAnonymous: true, planKey: 'subscription' },
  expired: { planKey: 'subscription', planExpiresAt: '2000-01-01T00:00:00Z' },
  paid: { planKey: 'subscription', planExpiresAt: '2099-01-01T00:00:00Z' },
  unknown: { planKey: 'other' },
  free: { planKey: 'basic' },
}
const reads = []
setStore({
  findById: async (table, id) => {
    reads.push([table, id])
    return users[id]
  },
})
api.configurePlanCache({
  maxEntries: 2,
  effectivePlanKeyResolver: (key, date, id) => (id === 'trial' ? 'subscription' : key),
})
const cache = []
for (const id of ['paid', 'paid', 'expired', 'guest', 'paid', 'trial', 'absent', 'unknown']) {
  const state = await api.getCachedPlanState(id)
  cache.push([id, state, api.planCacheSize()])
}
const initial = reads.slice()
api.clearPlanCache()
const cases = []
for (const id of [null, 'free', 'paid', 'guest', 'trial', 'absent', 'expired', 'unknown']) {
  const result = []
  const locals = { session: { userId: id } }
  for (const fn of [
    api.requireCategory('paid', 'free'),
    api.requireCategoryAtLeast('paid'),
    api.requireCategoryAtLeast('missing'),
    api.enforceLimit({
      limitType: 'items',
      getLimit: (x) => x.items,
      getCurrent: () => 5,
      status: 429,
    }),
  ]) {
    const row = {}
    await fn(
      {},
      {
        locals,
        status(s) {
          row.status = s
          return this
        },
        json(b) {
          row.body = b
        },
      },
      () => (row.next = true),
    )
    result.push(row)
  }
  cases.push({ id, tier: await api.getEffectiveTier({ locals }), result })
}
const limits = ['anonymous', 'free', 'paid', 'other'].map((category) =>
  api.buildLimitError({
    limitType: 'items',
    category,
    currentLimit: 5,
    retryAfter: 0,
    resolveUpgradedLimit: (l) => l.items,
  }),
)
console.log(JSON.stringify({ users, failures, cache, initial, cases, limits }))
