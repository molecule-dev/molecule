import http from 'node:http'
import express from 'express'
import { bond, reset as resetBonds } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import {
  createBillingRoutes,
  defineTiers,
  billingRoutesSecretDefinitions,
} from '@molecule/api-billing-routes'

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
resetBonds()
bond('logger', silentLogger)

let emptyErr = null
try {
  defineTiers([])
} catch (e) {
  emptyErr = e.message
}
let dupErr = null
try {
  defineTiers([
    { id: 'a', name: 'A', features: [] },
    { id: 'a', name: 'A2', features: [] },
  ])
} catch (e) {
  dupErr = e.message
}

const tiers = defineTiers([
  { id: 'free', name: 'Free', features: ['5 projects'], priceMonthly: 0, limits: { projects: 5 } },
  {
    id: 'pro_monthly',
    name: 'Pro Monthly',
    features: ['Unlimited'],
    priceMonthly: 1200,
    stripePriceId: 'price_pro_mo',
    limits: { projects: 100 },
  },
  {
    id: 'pro_yearly',
    name: 'Pro Yearly',
    features: ['Unlimited'],
    priceYearly: 9950,
    stripePriceId: 'price_pro_yr',
    limits: { projects: 100 },
  },
])

let unknownTierErr = null
try {
  tiers.requireTier('missing')
} catch (e) {
  unknownTierErr = e.message
}

const tierChecks = {
  emptyErr,
  dupErr,
  unknownTierErr,
  atLeastProFree: tiers.tierAtLeast('pro_monthly', 'free'),
  atLeastFreePro: tiers.tierAtLeast('free', 'pro_monthly'),
  atLeastUnknown: tiers.tierAtLeast('nope', 'free'),
}

const users = new Map([
  ['u-free', { id: 'u-free' }],
  ['u-pro', { id: 'u-pro', planKey: 'pro_monthly', planExpiresAt: '2099-01-01T00:00:00Z' }],
  ['u-expired', { id: 'u-expired', planKey: 'pro_monthly', planExpiresAt: '2020-01-01T00:00:00Z' }],
])
setStore({
  async findById(_t, id) {
    return users.get(id) ?? null
  },
})

const portalReturnUrls = []
const provider = {
  async updateSubscription({ userId, newProductId }) {
    if (userId === 'u-cfg') {
      const err = new Error('Set STRIPE_SECRET_KEY')
      err.statusCode = 503
      err.errorKey = 'config.notConfigured'
      throw err
    }
    if (newProductId === 'price_pro_yr') {
      return {
        updated: true,
        subscription: { expiresAt: '2099-01-01T00:00:00Z', autoRenews: true },
      }
    }
    return { checkoutUrl: `https://checkout.stripe.test/${userId}/${newProductId}` }
  },
  async cancelSubscription({ userId }) {
    return userId === 'u-pro'
  },
  async createPortalSession({ userId, returnUrl }) {
    portalReturnUrls.push(returnUrl)
    return { url: `https://billing.stripe.test/session/${userId}` }
  },
}

process.env.APP_ORIGIN = 'https://app.example.com'

const app = express()
app.use(express.json())
app.use((req, res, next) => {
  const uid = req.headers['x-test-user']
  if (typeof uid === 'string' && uid) res.locals.session = { userId: uid }
  next()
})
app.use('/billing', createBillingRoutes({ tiers, provider }))
app.use('/billing-no-provider', createBillingRoutes({ tiers }))
app.use(
  '/billing-no-portal',
  createBillingRoutes({
    tiers,
    provider: {
      async updateSubscription() {
        return { checkoutUrl: 'https://x' }
      },
      async cancelSubscription() {
        return true
      },
    },
  }),
)

const server = http.createServer(app)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const base = `http://127.0.0.1:${port}`

async function call(method, path, user, body) {
  const headers = {}
  if (user) headers['x-test-user'] = user
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, body: await res.json() }
}

const results = {
  tierChecks,
  secrets: billingRoutesSecretDefinitions,
  tiersWithProvider: await call('GET', '/billing/tiers'),
  tiersWithoutProvider: await call('GET', '/billing-no-provider/tiers'),
  statusUnauthed: await call('GET', '/billing/status'),
  statusFree: await call('GET', '/billing/status', 'u-free'),
  statusPro: await call('GET', '/billing/status', 'u-pro'),
  statusExpired: await call('GET', '/billing/status', 'u-expired'),
  checkoutUnauthed: await call('POST', '/billing/checkout', null, { priceId: 'price_pro_mo' }),
  checkoutInvalid: await call('POST', '/billing/checkout', 'u-free', {}),
  checkoutUnknown: await call('POST', '/billing/checkout', 'u-free', { priceId: 'price_bogus' }),
  checkoutUnavailable: await call('POST', '/billing-no-provider/checkout', 'u-free', {
    priceId: 'price_pro_mo',
  }),
  checkoutRedirect: await call('POST', '/billing/checkout', 'u-free', { priceId: 'price_pro_mo' }),
  checkoutUpdated: await call('POST', '/billing/checkout', 'u-pro', { priceId: 'price_pro_yr' }),
  checkoutConfigErr: await call('POST', '/billing/checkout', 'u-cfg', { priceId: 'price_pro_mo' }),
  cancelUnauthed: await call('POST', '/billing/cancel'),
  cancelOk: await call('POST', '/billing/cancel', 'u-pro'),
  cancelNone: await call('POST', '/billing/cancel', 'u-free'),
  portalUnauthed: await call('POST', '/billing/portal'),
  portalNotSupported: await call('POST', '/billing-no-portal/portal', 'u-pro', {
    returnPath: '/billing',
  }),
  portalRelativePath: await call('POST', '/billing/portal', 'u-pro', { returnPath: '/billing' }),
  portalSameOriginUrl: await call('POST', '/billing/portal', 'u-pro', {
    returnUrl: 'https://app.example.com/settings',
  }),
  portalOpenRedirectBlocked: await call('POST', '/billing/portal', 'u-pro', {
    returnUrl: 'https://evil.example.com/phish',
  }),
  portalProtocolRelativeBlocked: await call('POST', '/billing/portal', 'u-pro', {
    returnPath: '//evil.example.com/phish',
  }),
  portalReturnUrls,
}

server.close()
console.log(JSON.stringify(results))
