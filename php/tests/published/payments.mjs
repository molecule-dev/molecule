import * as p from '@molecule/api-payments'
const environments = []
for (const env of [
  {},
  { PORT: '5000' },
  {
    APP_ORIGIN: 'https://example.test///',
    ORIGIN: 'ignored',
    PAYMENTS_PLAN_UPDATED_PATH: 'paid',
    PAYMENTS_CHECKOUT_CANCEL_PATH: 'cancel',
    PAYMENTS_BILLING_RETURN_PATH: 'home',
  },
  { ORIGIN: 'https://shop.test/' },
]) {
  for (const k of [
    'PORT',
    'APP_ORIGIN',
    'ORIGIN',
    'PAYMENTS_PLAN_UPDATED_PATH',
    'PAYMENTS_CHECKOUT_CANCEL_PATH',
    'PAYMENTS_BILLING_RETURN_PATH',
  ])
    delete process.env[k]
  Object.assign(process.env, env)
  const options = { provider: 'test & demo', sessionIdToken: '{ID}' }
  const paths = ['/account', '//external.test', '/bad\\path', 'https://outside.test', '']
  environments.push({
    env,
    options,
    origin: p.resolveAppOrigin(),
    checkout: p.resolveCheckoutRedirectUrls(options),
    paths: paths.map((path) => [path, p.resolveBillingPortalReturnUrl(path)]),
  })
}
console.log(
  JSON.stringify({
    environments,
    statuses: ['active', 'trialing', 'canceled', 'unpaid', 'incomplete'].map((s) => [
      s,
      p.isActiveStatus(s),
    ]),
    errors: [
      null,
      { errorKey: 'config.notConfigured', statusCode: 403 },
      { errorKey: 'config.notConfigured', statusCode: '403' },
    ].map((e) => [e, p.isConfigNotConfiguredError(e)]),
  }),
)
