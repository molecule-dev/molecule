import * as p from '@molecule/api-payments'
import * as s from '@molecule/api-staging'
import * as g from '@molecule/api-git-provider'
import * as a from '@molecule/api-project-archive'
import * as w from '@molecule/api-wearable'
import * as m from '@molecule/api-content-moderation'
import { validateBonds } from '@molecule/api-bond'
function attempt(fn) {
  try {
    return fn() ?? true
  } catch (e) {
    return e.message
  }
}
const rows = [p.DEFAULT_PLAN_UPDATED_PATH]
for (const status of [
  'active',
  'canceled',
  'expired',
  'past_due',
  'trialing',
  'paused',
  'pending',
  'unknown',
])
  rows.push(p.isActiveStatus(status))
for (const statusCode of [400, '400', null])
  rows.push(p.isConfigNotConfiguredError({ statusCode, errorKey: 'config.notConfigured' }))
for (const [port, app, origin, override] of [
  ['', '', '', false],
  ['0', '', '', false],
  ['5000', '', '', false],
  ['bad', 'https://app.test///', 'https://other.test', true],
  ['8080', '', 'https://fallback.test/', true],
]) {
  Object.assign(process.env, {
    PORT: port,
    APP_ORIGIN: app,
    ORIGIN: origin,
    PAYMENTS_PLAN_UPDATED_PATH: override ? 'paid' : '',
    PAYMENTS_CHECKOUT_CANCEL_PATH: override ? '/cancel' : '',
    PAYMENTS_BILLING_RETURN_PATH: override ? 'billing' : '',
  })
  rows.push(
    p.resolveAppOrigin(),
    p.resolveCheckoutRedirectUrls({
      provider: "é +/&!'~()",
      sessionIdToken: '{CHECKOUT_SESSION_ID}',
    }),
    p.resolveCheckoutRedirectUrls({ provider: 'stripe' }),
  )
  for (const path of [
    undefined,
    '',
    '/return',
    '//external.test',
    '/bad\\path',
    'https://external.test',
    'relative',
    '/a?b=1',
  ])
    rows.push(p.resolveBillingPortalReturnUrl(path))
}
rows.push(s.hasProvider(), s.getProvider())
s.setProvider({ name: 'one' })
rows.push(s.hasProvider(), s.getProvider().name)
for (const name of [
  'refs/heads/Feature/foo_-Bar',
  '---',
  '🔥source',
  'A'.repeat(39) + '-ok',
  'REFS/HEADS/dev--123',
  'demo/☕',
])
  for (const limit of [undefined, 0, 3, -2]) rows.push(s.branchToSlug(name, limit))
const gitSnapshot = () =>
  rows.push(
    g.listGitProviders().map((v) => v.id),
    g.hasGitProvider('git'),
    g.getGitProvider('git')?.n,
    attempt(() => g.requireGitProvider('other')),
  )
gitSnapshot()
for (const [id, n] of [
  ['z', 1],
  ['git', 2],
  ['a', 3],
  ['git', 4],
])
  g.registerGitProvider({ id, n })
gitSnapshot()
rows.push(g.requireGitProvider('git').n)
g.clearGitProviders()
gitSnapshot()
rows.push(
  w.hasProvider('z'),
  w.getOptionalProvider('z'),
  attempt(() => w.getProvider('z')),
)
w.setProvider('z', 'first')
w.setProvider('a', 'second')
w.setProvider('z', 'updated')
rows.push(w.listProviders(), w.getProvider('z'), w.getOptionalProvider('a'), w.hasProvider('a'))
rows.push(
  a.ARCHIVE_FORMAT_VERSION,
  a.getProvider(),
  a.hasProvider(),
  attempt(a.requireProvider),
  a.hasExternalStateProviders(),
  a.getExternalStateProvider('x'),
)
a.setProvider('provider')
a.setExternalStateProvider({ kind: 'x', version: 1 })
a.setExternalStateProvider({ kind: 'y' })
a.setExternalStateProvider({ kind: 'x', version: 2 })
rows.push(
  a.hasProvider(),
  a.getProvider(),
  a.requireProvider(),
  a.hasExternalStateProviders(),
  [...a.getExternalStateProviders().keys()],
  a.getExternalStateProvider('x').version,
)
rows.push(
  m.hasProvider(),
  m.getProvider(),
  m.hasClassifier(),
  m.getClassifier(),
  attempt(m.requireProvider),
  attempt(m.requireClassifier),
  attempt(validateBonds),
)
m.setProvider('review')
m.setClassifier('classify')
rows.push(
  m.hasProvider(),
  m.getProvider(),
  m.hasClassifier(),
  m.getClassifier(),
  m.requireProvider(),
  m.requireClassifier(),
  attempt(validateBonds),
)
console.log(JSON.stringify(rows))
