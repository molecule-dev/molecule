import * as api from '@molecule/api-entitlements'
import { setStore } from '@molecule/api-database'
const tiers = {
  guest: { category: 'anonymous', limits: { posts: 1 } },
  basic: { category: 'free', limits: { posts: 2 } },
  paid: { category: 'pro', limits: { posts: 8 } },
}
const categoryOrder = ['anonymous', 'free', 'pro']
const config = { tiers, categoryOrder, defaultPlanKey: 'basic' }
const users = {
  trial: { planKey: 'paid', planExpiresAt: '2099-01-01T00:00:00Z' },
  past: { planKey: 'paid', planExpiresAt: '2000-01-01T00:00:00Z' },
  guest: { isAnonymous: true, planKey: 'basic' },
  unknown: { planKey: 'other' },
  special: { planKey: null },
}
const reads = []
setStore({
  findById: async (table, id) => {
    reads.push([table, id])
    return users[id]
  },
})
const errors = []
for (const fn of [
  () => api.getProvider(),
  () => api.defineTiers({ ...config, defaultPlanKey: 'other' }),
  () => api.defineTiers({ ...config, categoryOrder: ['anonymous', 'free'] }),
]) {
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
const reg = api.defineTiers(config)
api.setProvider(reg)
const lookup = [
  api.hasProvider(),
  reg.getAllTiers(),
  reg.getDefaultTier(),
  ...[null, 'basic', 'unknown', 'paid'].map(reg.findTier),
  ...[...categoryOrder, 'missing'].map((key) => [
    reg.getCategoryRank(key),
    reg.getNextCategory(key),
  ]),
]
const limits = categoryOrder.map((category) =>
  api.buildLimitError({
    category,
    limitType: 'posts',
    currentLimit: 2,
    retryAfter: 0,
    resolveUpgradedLimit: (l) => l.posts,
  }),
)
api.configurePlanCache({
  maxEntries: 2,
  effectivePlanKeyResolver: (key, expires, id) => (id === 'special' ? 'paid' : key),
})
const cache = []
for (const id of [
  'trial',
  'past',
  'trial',
  'special',
  'past',
  'trial',
  'guest',
  'unknown',
  'missing',
]) {
  cache.push([await api.getCachedPlanState(id), api.planCacheSize()])
}
api.invalidateCachedPlanKey('unknown')
cache.push(api.planCacheSize())
api.clearPlanCache()
api.configurePlanCache({ ttlMs: 0 })
await api.getCachedPlanKey('past')
api.sweepExpiredPlanCacheEntries()
cache.push(api.planCacheSize())
api.configurePlanCache({ ttlMs: 300000, maxEntries: 100 })
const rules = [
  api.requireCategory('pro', 'free'),
  api.requireCategoryAtLeast('pro'),
  api.requireCategoryAtLeast('unknown'),
  api.enforceLimit({
    limitType: 'posts',
    getLimit: (l) => l.posts,
    getCurrent: (id, req) => req.count,
    status: 429,
  }),
]
const results = []
for (const id of [null, ...Object.keys(users), 'missing']) {
  const res = {
    locals: { session: { userId: id } },
    status(code) {
      this.code = code
      return this
    },
    json(body) {
      results.push([this.code, body])
    },
  }
  results.push(await api.getEffectiveTier(res))
  for (const count of [0, 1, 2, 8])
    for (const rule of rules) await rule({ count }, res, () => results.push([204, null]))
}
console.log(
  JSON.stringify({ users, config, expected: [errors, lookup, limits, cache, reads, ...results] }),
)
