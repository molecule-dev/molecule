import { bond, reset, unexpectBond, validateBonds } from '@molecule/api-bond'
import {
  buildLimitError,
  clearPlanCache,
  configurePlanCache,
  defineTiers,
  enforceLimit,
  getCachedPlanKey,
  getCachedPlanState,
  getProvider,
  hasProvider,
  invalidateCachedPlanKey,
  planCacheSize,
  requireCategory,
  requireCategoryAtLeast,
  setProvider,
  sweepExpiredPlanCacheEntries,
} from '@molecule/api-entitlements'

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

unexpectBond('database')
unexpectBond('datastore')

const out = {}

// 1. Unbonded errors
out.initialHasProvider = hasProvider()
out.missingProviderError = catchMsg(() => getProvider())
out.unbondedValidate = catchMsg(() => validateBonds())

// 2. defineTiers validation errors
out.missingDefaultErr = catchMsg(() =>
  defineTiers({
    tiers: { free: { planKey: 'free', category: 'free', name: 'Free', limits: { maxPosts: 5 } } },
    defaultPlanKey: 'missing',
    categoryOrder: ['free'],
  }),
)
out.missingCategoryErr = catchMsg(() =>
  defineTiers({
    tiers: {
      free: { planKey: 'free', category: 'free', name: 'Free', limits: { maxPosts: 5 } },
      pro: { planKey: 'pro', category: 'enterprise', name: 'Pro', limits: { maxPosts: 100 } },
    },
    defaultPlanKey: 'free',
    categoryOrder: ['free'],
  }),
)

const tiersConfig = {
  tiers: {
    anonymous: {
      planKey: 'anonymous',
      category: 'anonymous',
      name: 'Guest',
      limits: { maxPosts: 1 },
    },
    free: { planKey: 'free', category: 'free', name: 'Free', limits: { maxPosts: 5 } },
    proMonthly: { planKey: 'proMonthly', category: 'pro', name: 'Pro', limits: { maxPosts: 100 } },
    teamMonthly: {
      planKey: 'teamMonthly',
      category: 'team',
      name: 'Team',
      limits: { maxPosts: 1000 },
    },
  },
  defaultPlanKey: 'free',
  categoryOrder: ['anonymous', 'free', 'pro', 'team'],
}
const registry = defineTiers(tiersConfig)
setProvider(registry)
validateBonds()

out.registry = {
  hasProvider: hasProvider(),
  defaultTier: registry.getDefaultTier(),
  allTiers: registry.getAllTiers(),
  findNull: registry.findTier(null),
  findUnknown: registry.findTier('nonexistent'),
  findPro: registry.findTier('proMonthly'),
  ranks: {
    anonymous: registry.getCategoryRank('anonymous'),
    pro: registry.getCategoryRank('pro'),
    missing: registry.getCategoryRank('unknown'),
  },
  next: {
    anonymous: registry.getNextCategory('anonymous'),
    free: registry.getNextCategory('free'),
    team: registry.getNextCategory('team'),
    missing: registry.getNextCategory('unknown'),
  },
}

// 3. buildLimitError cases
out.limitErrors = {
  anon: buildLimitError({
    limitType: 'maxPosts',
    category: 'anonymous',
    currentLimit: 1,
    resolveUpgradedLimit: (l) => l.maxPosts,
  }),
  freeWithRetry: buildLimitError({
    limitType: 'maxPosts',
    category: 'free',
    currentLimit: 5,
    resolveUpgradedLimit: (l) => l.maxPosts,
    retryAfter: 60,
  }),
  teamTopCustomMsg: buildLimitError({
    limitType: 'maxPosts',
    category: 'team',
    currentLimit: 1000,
    resolveUpgradedLimit: (l) => l.maxPosts,
    message: 'Custom ceiling hit.',
  }),
}

// 4. Plan cache behavior
const users = {
  u_anon: { id: 'u_anon', isAnonymous: true, planKey: 'proMonthly' },
  u_pro: { id: 'u_pro', planKey: 'proMonthly', planExpiresAt: '2099-01-01T00:00:00.000Z' },
  u_expired: { id: 'u_expired', planKey: 'proMonthly', planExpiresAt: '2020-01-01T00:00:00.000Z' },
  u_free: { id: 'u_free', planKey: null },
  u_iap: { id: 'u_iap', planKey: 'appleMonthly', planExpiresAt: null },
}
let dbCalls = 0
bond('datastore', {
  async findById(table, id) {
    dbCalls++
    return table === 'users' ? (users[id] ?? null) : null
  },
})

clearPlanCache()
configurePlanCache({
  ttlMs: 60_000,
  maxEntries: 3,
  effectivePlanKeyResolver: (planKey, planExpiresAt) =>
    planKey?.startsWith('apple') && !planExpiresAt ? null : planKey,
})

const sAnon = await getCachedPlanState('u_anon')
const sPro1 = await getCachedPlanState('u_pro')
const sPro2 = await getCachedPlanKey('u_pro') // cache hit
const sExpired = await getCachedPlanState('u_expired')
const sizeAt3 = planCacheSize()
const sIap = await getCachedPlanState('u_iap') // triggers FIFO eviction
const sizeAfterEvict = planCacheSize()
invalidateCachedPlanKey('u_pro')
const sizeAfterInvalidate = planCacheSize()
sweepExpiredPlanCacheEntries()

out.cache = {
  sAnon,
  sPro1,
  sPro2,
  sExpired,
  sIap,
  dbCalls,
  sizeAt3,
  sizeAfterEvict,
  sizeAfterInvalidate,
}

// 5. Middleware behavior
const runMw = async (mw, userId) => {
  let status = null
  let json = null
  let nextCalled = false
  const res = {
    locals: userId ? { session: { userId } } : {},
    status(c) {
      status = c
      return this
    },
    json(b) {
      json = b
      return this
    },
    set() {
      return this
    },
  }
  await mw({}, res, () => {
    nextCalled = true
  })
  return { status, json, nextCalled }
}

out.middleware = {
  catUnauth: await runMw(requireCategory('pro'), null),
  catDenied: await runMw(requireCategory('pro', 'team'), 'u_free'),
  catAllowed: await runMw(requireCategory('pro', 'team'), 'u_pro'),
  atLeastDenied: await runMw(requireCategoryAtLeast('pro'), 'u_expired'),
  atLeastAllowed: await runMw(requireCategoryAtLeast('pro'), 'u_pro'),
  atLeastUnknown: await runMw(requireCategoryAtLeast('nonexistent'), 'u_pro'),
  limitUnauth: await runMw(
    enforceLimit({ limitType: 'maxPosts', getLimit: (l) => l.maxPosts, getCurrent: () => 0 }),
    null,
  ),
  limitAllowed: await runMw(
    enforceLimit({ limitType: 'maxPosts', getLimit: (l) => l.maxPosts, getCurrent: () => 4 }),
    'u_free',
  ),
  limitBlockedDefault: await runMw(
    enforceLimit({ limitType: 'maxPosts', getLimit: (l) => l.maxPosts, getCurrent: () => 5 }),
    'u_free',
  ),
  limitBlocked429: await runMw(
    enforceLimit({
      limitType: 'maxPosts',
      getLimit: (l) => l.maxPosts,
      getCurrent: () => 1,
      status: 429,
    }),
    'u_anon',
  ),
}

reset()
process.stdout.write(JSON.stringify(out))
