import * as api from '@molecule/api-entitlements'
import { setStore } from '@molecule/api-database'
const categories = ['anonymous', 'free', 'paid', 'business']
const tiers = Object.fromEntries(
  categories.map((category, i) => [
    category,
    {
      planKey: category,
      category,
      name: category.toUpperCase(),
      limits: { jobs: [1, 3, 7, 30][i] },
    },
  ]),
)
const options = { tiers, defaultPlanKey: 'free', categoryOrder: categories }
const errors = [api.hasProvider()]
for (const fn of [
  api.getProvider,
  () => api.defineTiers({ ...options, defaultPlanKey: 'missing' }),
  () => api.defineTiers({ ...options, categoryOrder: categories.slice(1) }),
]) {
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
const reg = api.defineTiers(options)
api.setProvider(reg)
const registry = [
  api.hasProvider(),
  api.getProvider() === reg,
  reg.getDefaultTier(),
  reg.getAllTiers(),
]
const limits = []
for (const key of [...categories, 'missing']) {
  registry.push(reg.findTier(key), reg.getCategoryRank(key), reg.getNextCategory(key))
  for (const currentLimit of [0, 1, 1.25, 99])
    for (const message of [undefined, 'custom'])
      for (const retryAfter of [undefined, 0, 10]) {
        const input = { limitType: 'jobs', currentLimit, category: key, message, retryAfter }
        limits.push({
          input,
          expected: api.buildLimitError({ ...input, resolveUpgradedLimit: (l) => l.jobs }),
        })
      }
}
const base = Date.parse('2026-03-01T10:00:00Z')
let now = base
Date.now = () => now
const users = {
  anon: { isAnonymous: true, planKey: 'paid' },
  basic: {},
  premium: { planKey: 'paid' },
  org: { planKey: 'business' },
  stale: { planKey: 'business', planExpiresAt: new Date(base - 1).toISOString() },
  short: { planKey: 'paid', planExpiresAt: new Date(base + 10).toISOString() },
  invalid: { planKey: 'paid', planExpiresAt: 'bad' },
  trial: { planKey: 'unknown' },
}
const reads = [],
  resolves = [],
  cache = [],
  http = []
setStore({
  findById: async (table, id) => {
    reads.push([table, id])
    return users[id]
  },
})
api.configurePlanCache({
  ttlMs: 100,
  maxEntries: 3,
  effectivePlanKeyResolver: (key, expires, id) => {
    resolves.push([key, expires, id])
    return id === 'trial' ? 'business' : key
  },
})
for (const [ms, id] of [
  [0, 'short'],
  [1, 'short'],
  [11, 'short'],
  [12, 'anon'],
  [13, 'stale'],
  [14, 'trial'],
  [15, 'anon'],
  [16, 'invalid'],
  [17, 'missing'],
  [18, 'stale'],
  [19, 'stale'],
  [120, 'org'],
  [121, 'short'],
]) {
  now = base + ms
  if (ms === 19) api.invalidateCachedPlanKey(id)
  if (ms === 120) api.sweepExpiredPlanCacheEntries()
  cache.push({
    ms,
    id,
    state: await api.getCachedPlanState(id),
    key: await api.getCachedPlanKey(id),
    size: api.planCacheSize(),
  })
}
api.clearPlanCache()
api.configurePlanCache({ maxEntries: 20, effectivePlanKeyResolver: null })
for (const id of [null, ...Object.keys(users), 'missing']) {
  for (const mode of ['require', 'minimum', 'usage'])
    for (const category of [...categories, 'unconfigured'])
      for (const usage of [0, 1, 3, 7, 30]) {
        const trace = []
        const res = {
          locals: { session: { userId: id } },
          status(status) {
            trace.push(status)
            return this
          },
          json(body) {
            trace.push(body)
            return this
          },
        }
        const tier = await api.getEffectiveTier(res)
        const fn =
          mode === 'require'
            ? api.requireCategory(category, 'business')
            : mode === 'minimum'
              ? api.requireCategoryAtLeast(category)
              : api.enforceLimit({
                  limitType: 'jobs',
                  status: 429,
                  getLimit: (l) => l.jobs,
                  getCurrent: async (user) => {
                    trace.push(user)
                    return usage
                  },
                })
        await fn({}, res, () => trace.push('next'))
        http.push({ id, mode, category, usage, tier, trace })
      }
}
console.log(
  JSON.stringify({ users, reads, resolves, cache, http, errors, registry, limits, options, base }),
)
