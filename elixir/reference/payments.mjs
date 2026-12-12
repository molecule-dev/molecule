import * as p from '@molecule/api-payments'
const result = {
  path: p.DEFAULT_PLAN_UPDATED_PATH,
  active: [
    'trialing',
    'active',
    'paused',
    'past_due',
    'canceled',
    'incomplete',
    'unpaid',
    null,
  ].map((s) => [s, p.isActiveStatus(s)]),
  errors: [
    null,
    {},
    'failed',
    ...['config.notConfigured', 'other'].flatMap((errorKey) =>
      [400, '400', null].map((statusCode) => ({ statusCode, errorKey })),
    ),
  ].map((e) => [e, p.isConfigNotConfiguredError(e)]),
  origins: [],
}
for (const env of [
  {},
  { PORT: '0' },
  { PORT: '5001' },
  { PORT: 'bad' },
  { APP_ORIGIN: '', ORIGIN: 'https://fallback.test/' },
  {
    APP_ORIGIN: 'https://example.test///',
    ORIGIN: 'ignored',
    PAYMENTS_PLAN_UPDATED_PATH: 'paid',
    PAYMENTS_CHECKOUT_CANCEL_PATH: 'cancel',
    PAYMENTS_BILLING_RETURN_PATH: '/account',
  },
]) {
  for (const key of [
    'PORT',
    'ORIGIN',
    'APP_ORIGIN',
    'PAYMENTS_BILLING_RETURN_PATH',
    'PAYMENTS_PLAN_UPDATED_PATH',
    'PAYMENTS_CHECKOUT_CANCEL_PATH',
  ])
    delete process.env[key]
  Object.assign(process.env, env)
  result.origins.push([
    env,
    p.resolveAppOrigin(),
    ['stripe', 'user +/é!*()~'].flatMap((provider) =>
      ['', '{CHECKOUT_SESSION_ID}'].map((sessionIdToken) => [
        provider,
        sessionIdToken,
        p.resolveCheckoutRedirectUrls({ provider, sessionIdToken }),
      ]),
    ),
    [null, '', '//other.test', '/\\other', 'https://other.test', '/profile?q=hi', '/'].map(
      (path) => [path, p.resolveBillingPortalReturnUrl(path)],
    ),
  ])
}
console.log(JSON.stringify(result))
