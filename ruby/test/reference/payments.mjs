import * as p from '@molecule/api-payments'
const statuses = [
  'active',
  'trialing',
  'expired',
  'incomplete',
  'unpaid',
  'canceled',
  'past_due',
  null,
]
const errors = [
  null,
  {},
  ...[503, '503', null].map((statusCode) => ({ errorKey: 'config.notConfigured', statusCode })),
  { errorKey: 'other', statusCode: 503 },
]
const paths = [
  null,
  1,
  '',
  'billing',
  '/plan?ok=1',
  '//example.org',
  'https://example.org',
  '/a\\b',
  '/',
]
const environments = [
  {},
  { PORT: '4512' },
  { PORT: 'invalid' },
  { PORT: '0', APP_ORIGIN: '', ORIGIN: 'https://test.example///' },
  {
    APP_ORIGIN: 'https://app.example/',
    ORIGIN: 'https://ignored.example',
    PAYMENTS_PLAN_UPDATED_PATH: 'ok',
    PAYMENTS_CHECKOUT_CANCEL_PATH: '/cancel',
    PAYMENTS_BILLING_RETURN_PATH: 'fallback',
  },
]
const redirects = environments.map((env) => {
  for (const key of new Set(environments.flatMap(Object.keys))) delete process.env[key]
  Object.assign(process.env, env)
  const provider = "Café /~&!'()"
  const sessionIdToken = env.APP_ORIGIN ? '{CHECKOUT_SESSION_ID}' : ''
  return {
    env,
    provider,
    sessionIdToken,
    checkout: p.resolveCheckoutRedirectUrls({ provider, sessionIdToken }),
    billing: paths.map((v) => p.resolveBillingPortalReturnUrl(v)),
  }
})
console.log(
  JSON.stringify({
    statuses,
    active: statuses.map(p.isActiveStatus),
    errors,
    tagged: errors.map(p.isConfigNotConfiguredError),
    paths,
    redirects,
  }),
)
