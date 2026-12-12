import { createBillingRoutes, defineTiers } from '@molecule/api-billing-routes'
import { bond } from '@molecule/api-bond'
import { once } from 'node:events'
import express from 'express'
process.env.APP_ORIGIN = 'https://app.test///'
const items = [
  { id: 'free', name: 'Free', features: [] },
  {
    id: 'paid',
    name: 'Plus',
    features: ['export'],
    priceMonthly: 1090,
    stripePriceId: 'plus',
    limits: { n: 2 },
  },
  { id: 'year', name: 'Annual', features: [], priceYearly: 9900, stripePriceId: 'annual' },
]
const tiers = defineTiers(items)
const access = []
for (const fn of [
  () => defineTiers([]),
  () => defineTiers([...items, items[0]]),
  () => tiers.requireTier('x'),
])
  try {
    fn()
  } catch (e) {
    access.push(e.message)
  }
for (const a of ['free', 'paid', 'year', 'unknown'])
  for (const b of ['free', 'paid', 'year', 'unknown']) access.push(tiers.tierAtLeast(a, b))
const app = express()
app.use(express.json())
let mode
const calls = []
bond('logger', { warn: () => {} })
bond('datastore', {
  findById: async (table, id) => {
    calls.push([table, id])
    return { planKey: 'paid', planExpiresAt: mode === 'expired' ? '2001-01-01' : null }
  },
})
const checked = (result) => {
  if (mode === 'throw') throw new Error('test failure')
  if (mode === 'config')
    throw Object.assign(new Error('missing configuration'), {
      errorKey: 'config.notConfigured',
      statusCode: 503,
    })
  return result
}
const provider = {
  updateSubscription: async ({ userId, newProductId }) => {
    calls.push([userId, newProductId])
    return checked(
      mode === 'empty'
        ? {}
        : newProductId === 'annual'
          ? { updated: true, subscription: { plan: 'year' } }
          : { checkoutUrl: 'https://demo.test/checkout' },
    )
  },
  cancelSubscription: async ({ userId }) => {
    calls.push([userId])
    return checked(mode !== 'empty')
  },
  createPortalSession: async ({ userId, returnUrl }) => {
    calls.push([userId, returnUrl])
    return checked(mode === 'empty' ? null : { url: 'https://demo.test/session' })
  },
}
for (const [prefix, bonded] of [
  ['on', provider],
  ['off', undefined],
  ['limited', {}],
]) {
  app.use(
    '/' + prefix,
    createBillingRoutes({
      tiers,
      provider: bonded,
      resolveUserId: () => (mode === 'anon' ? null : 'reader'),
    }),
  )
}
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const rows = []
async function request(prefix, op, body, scenario) {
  mode = scenario
  const method = ['tiers', 'status'].includes(op) ? 'GET' : 'POST'
  calls.length = 0
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/' + prefix + '/' + op, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
  rows.push({
    prefix,
    op,
    body,
    scenario,
    status: res.status,
    result: await res.json(),
    calls: [...calls],
  })
}
try {
  for (const prefix of ['on', 'off', 'limited'])
    for (const op of ['tiers', 'status', 'checkout', 'cancel', 'portal'])
      for (const scenario of ['anon', 'normal', 'empty', 'config', 'throw', 'expired'])
        await request(prefix, op, { priceId: 'plus' }, scenario)
  for (const priceId of [null, 4, '', 'missing', 'annual'])
    await request('on', 'checkout', { priceId }, 'normal')
  for (const body of [
    { returnPath: '/settings?x=1' },
    { returnPath: '//other.test' },
    { returnPath: '/\\other.test' },
    { returnUrl: 'https://app.test/ok' },
    { returnUrl: 'https://app.test.evil/test' },
  ])
    await request('on', 'portal', body, 'normal')
  console.log(JSON.stringify({ access, rows }))
} finally {
  server.close()
}
