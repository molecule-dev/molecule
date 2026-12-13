import http from 'node:http'

import express from 'express'

import { bond, reset } from '@molecule/api-bond'
import {
  billingRoutesSecretDefinitions,
  createBillingRoutes,
  defineTiers,
} from '@molecule/api-billing-routes'

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

const out = {}

// 1. Secrets & defineTiers
out.secrets = billingRoutesSecretDefinitions
out.tiersErrors = {
  empty: catchMsg(() => defineTiers([])),
  duplicate: catchMsg(() =>
    defineTiers([
      { id: 'free', name: 'Free', features: [] },
      { id: 'free', name: 'Dup', features: [] },
    ]),
  ),
}

const tiers = defineTiers([
  { id: 'free', name: 'Free', features: ['5 projects'], priceMonthly: 0, limits: { max: 5 } },
  {
    id: 'pro_monthly',
    name: 'Pro Monthly',
    features: ['Unlimited', 'Support'],
    priceMonthly: 1250,
    stripePriceId: 'price_pro_m',
    limits: { max: 100 },
  },
  {
    id: 'pro_yearly',
    name: 'Pro Yearly',
    features: ['Unlimited'],
    priceYearly: 12000,
    stripePriceId: 'price_pro_y',
  },
])

out.tiers = {
  pricing: tiers.getPricingTiers(),
  byId: tiers.getTierById('pro_monthly'),
  missing: tiers.getTierById('nope') ?? null,
  requireMissingErr: catchMsg(() => tiers.requireTier('nope')),
  atLeast: [
    tiers.tierAtLeast('pro_yearly', 'pro_monthly'),
    tiers.tierAtLeast('pro_monthly', 'pro_monthly'),
    tiers.tierAtLeast('free', 'pro_monthly'),
    tiers.tierAtLeast('unknown', 'free'),
  ],
}

// Helper to hit an Express router over loopback
const hit = async (router, method, path, body, userId = 'user_42') => {
  const app = express()
  app.use(express.json())
  app.use((_req, res, next) => {
    if (userId) res.locals.session = { userId }
    next()
  })
  app.use('/billing', router)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const { port } = server.address()
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const resp = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: `/billing${path}`,
        headers: payload ? { 'content-type': 'application/json' } : {},
      },
      (res) => {
        let raw = ''
        res.on('data', (c) => (raw += c))
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }))
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
  await new Promise((r) => server.close(r))
  return resp
}

// 2. Plans bridge + full routes with bonded Stripe provider & datastore
let registeredPlans = null
bond('plans', {
  registerPlans(mapped) {
    registeredPlans = mapped
  },
  findPlan(key) {
    if (key === 'legacy_plus') return { title: 'Legacy Plus', capabilities: { premium: true } }
    return null
  },
})

const users = {
  user_free: { id: 'user_free', planKey: '' },
  user_pro: { id: 'user_pro', planKey: 'pro_monthly', planExpiresAt: '2099-01-01T00:00:00.000Z' },
  user_expired: {
    id: 'user_expired',
    planKey: 'pro_monthly',
    planExpiresAt: '2020-01-01T00:00:00.000Z',
  },
  user_legacy: { id: 'user_legacy', planKey: 'legacy_plus' },
}
bond('datastore', {
  async findById(table, id) {
    return table === 'users' ? (users[id] ?? null) : null
  },
})

const portalReturnUrls = []
const configErr = Object.assign(new Error('STRIPE_SECRET_KEY is not set.'), {
  statusCode: 503,
  errorKey: 'config.notConfigured',
})
let checkoutMode = 'url'
let cancelMode = 'ok'
const provider = {
  providerName: 'stripe',
  async updateSubscription({ newProductId }) {
    if (checkoutMode === 'url')
      return { updated: false, checkoutUrl: `https://checkout.test/${newProductId}` }
    if (checkoutMode === 'updated') return { updated: true, subscription: { autoRenews: true } }
    if (checkoutMode === 'config') throw configErr
    return { updated: false }
  },
  async cancelSubscription() {
    if (cancelMode === 'ok') return true
    if (cancelMode === 'false') return false
    if (cancelMode === 'config') throw configErr
    throw new Error('boom')
  },
  async createPortalSession({ returnUrl }) {
    portalReturnUrls.push(returnUrl)
    return { id: 'bps_1', url: `https://portal.test?ret=${encodeURIComponent(returnUrl)}` }
  },
}
bond('payments', 'stripe', provider)

process.env.APP_ORIGIN = 'https://app.example.com'
const router = createBillingRoutes({ tiers })
out.registeredPlans = registeredPlans

out.routes = {
  tiersPurchasable: await hit(router, 'GET', '/tiers', undefined, null),
  statusUnauth: await hit(router, 'GET', '/status', undefined, null),
  statusFree: await hit(router, 'GET', '/status', undefined, 'user_free'),
  statusPro: await hit(router, 'GET', '/status', undefined, 'user_pro'),
  statusExpired: await hit(router, 'GET', '/status', undefined, 'user_expired'),
  statusLegacyPlan: await hit(router, 'GET', '/status', undefined, 'user_legacy'),
  checkoutUnauth: await hit(router, 'POST', '/checkout', { priceId: 'price_pro_m' }, null),
  checkoutMissingPrice: await hit(router, 'POST', '/checkout', {}),
  checkoutUnknownPrice: await hit(router, 'POST', '/checkout', { priceId: 'price_bad' }),
  checkoutUrl: await hit(router, 'POST', '/checkout', { priceId: 'price_pro_m' }),
}

checkoutMode = 'updated'
out.routes.checkoutUpdated = await hit(router, 'POST', '/checkout', { priceId: 'price_pro_y' })
checkoutMode = 'fail'
out.routes.checkoutFail = await hit(router, 'POST', '/checkout', { priceId: 'price_pro_m' })
checkoutMode = 'config'
out.routes.checkoutConfigErr = await hit(router, 'POST', '/checkout', { priceId: 'price_pro_m' })

out.routes.cancelOk = await hit(router, 'POST', '/cancel', {})
cancelMode = 'false'
out.routes.cancelFalse = await hit(router, 'POST', '/cancel', {})
cancelMode = 'config'
out.routes.cancelConfigErr = await hit(router, 'POST', '/cancel', {})

out.routes.portalSafePath = await hit(router, 'POST', '/portal', {
  returnPath: '/settings/billing',
})
out.routes.portalProtocolRel = await hit(router, 'POST', '/portal', {
  returnPath: '//evil.com/phish',
})
out.routes.portalEvilUrl = await hit(router, 'POST', '/portal', {
  returnUrl: 'https://evil.com/phish',
})
out.routes.portalSameOriginUrl = await hit(router, 'POST', '/portal', {
  returnUrl: 'https://app.example.com/account',
})
out.portalReturnUrls = portalReturnUrls

// 3. Receipt-only provider (no updateSubscription, no createPortalSession)
const receiptRouter = createBillingRoutes({
  tiers,
  provider: { providerName: 'apple' },
})
out.receiptProvider = {
  tiersNonPurchasable: await hit(receiptRouter, 'GET', '/tiers', undefined, null),
  checkoutUnavailable: await hit(receiptRouter, 'POST', '/checkout', { priceId: 'price_pro_m' }),
  portalUnsupported: await hit(receiptRouter, 'POST', '/portal', {}),
}

reset()
process.stdout.write(JSON.stringify(out))
