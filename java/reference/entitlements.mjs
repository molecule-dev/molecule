import * as E from '@molecule/api-entitlements'
import { setStore } from '@molecule/api-database'
let now = Date.parse('2025-01-01T00:00:00Z')
Date.now = () => now
const tiers = {}
for (const [planKey, category, quota] of [
  ['visitor', 'anonymous', 0],
  ['basic', 'free', 3],
  ['pro', 'premium', 10],
  ['annual', 'premium', 12],
  ['org', 'business', 99],
])
  tiers[planKey] = { planKey, category, name: planKey.toUpperCase(), limits: { quota } }
const opts = {
  tiers,
  defaultPlanKey: 'basic',
  categoryOrder: ['anonymous', 'free', 'premium', 'business'],
}
const failure = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}
const errors = [
  failure(E.getProvider),
  failure(() => E.defineTiers({ ...opts, defaultPlanKey: 'none' })),
  failure(() => E.defineTiers({ ...opts, categoryOrder: ['anonymous', 'free'] })),
]
const registry = E.defineTiers(opts)
E.setProvider(registry)
const users = {
  anon: { isAnonymous: true, planKey: 'org' },
  zero: { planKey: 'visitor' },
  paid: { planKey: 'pro', planExpiresAt: new Date(now + 100).toISOString() },
  invalid: { planKey: 'annual', planExpiresAt: 'invalid' },
  expired: { planKey: 'pro', planExpiresAt: new Date(now - 1).toISOString() },
  org: { planKey: 'org' },
  trial: { planKey: 'trial' },
}
const reads = []
setStore({
  findById: async (table, id) => {
    reads.push([table, id])
    return users[id]
  },
})
const resolved = []
E.configurePlanCache({
  ttlMs: 300,
  maxEntries: 3,
  effectivePlanKeyResolver: (key, date, id) => {
    resolved.push([key, date, id])
    return key === 'trial' ? 'pro' : key
  },
})
const states = []
for (const [delta, id] of [
  [0, 'paid'],
  [40, 'paid'],
  [60, 'paid'],
  [0, 'anon'],
  [0, 'invalid'],
  [1, 'expired'],
  [0, 'org'],
  [0, 'paid'],
  [0, 'trial'],
  [1, 'trial'],
  [300, 'trial'],
  [1, 'missing'],
]) {
  now += delta
  states.push([
    delta,
    id,
    await E.getCachedPlanState(id),
    await E.getCachedPlanKey(id),
    E.planCacheSize(),
  ])
}
E.invalidateCachedPlanKey('trial')
const sizes = [E.planCacheSize()]
E.sweepExpiredPlanCacheEntries()
sizes.push(E.planCacheSize())
E.clearPlanCache()
sizes.push(E.planCacheSize())
const limits = []
for (const category of [...opts.categoryOrder, 'other'])
  for (const retryAfter of [null, 0, 45])
    limits.push(
      E.buildLimitError({
        category,
        limitType: 'posts',
        currentLimit: 7,
        resolveUpgradedLimit: (l) => l.quota,
        message: retryAfter === 0 ? 'custom' : undefined,
        retryAfter,
      }),
    )
const rows = []
for (const id of [null, '', 'missing', ...Object.keys(users)]) {
  const locals = { session: { userId: id } }
  const tier = await E.getEffectiveTier({ locals })
  const results = []
  for (const gate of [
    E.requireCategory('premium', 'business'),
    E.requireCategoryAtLeast('premium'),
    E.requireCategoryAtLeast('other'),
    ...[0, 3, 10, 99].map((value) =>
      E.enforceLimit({
        limitType: 'posts',
        getLimit: (l) => l.quota,
        getCurrent: () => value,
        status: 429,
      }),
    ),
  ]) {
    const out = { next: false, status: null, body: null }
    await gate(
      {},
      {
        locals,
        status(s) {
          out.status = s
          return this
        },
        json(b) {
          out.body = b
          return this
        },
      },
      () => {
        out.next = true
      },
    )
    results.push(out)
  }
  rows.push({ id, tier, results })
}
console.log(JSON.stringify({ users, opts, errors, states, sizes, limits, rows, reads, resolved }))
