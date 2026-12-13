import { handlers, routes } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
process.env.APP_ORIGIN = 'https://app.example.org'
process.env.NODE_ENV = 'test'
process.env.OAUTH_REQUIRE_STATE = 'true'
bond('config', { get: (key, fallback) => process.env[key] ?? fallback })
bond('analytics', { track: async () => {} })
const provider = 'fixture'
const configured = {
  serverName: provider,
  getAuthorizeUrl: (p) => 'https://example.org?' + new URLSearchParams(p),
  verify: async (code) =>
    code === 'invalid'
      ? null
      : { oauthServer: provider, oauthId: code, email: 'test@example.com', emailVerified: true },
}
bond('oauth', provider, configured)
bond('oauth', 'disabled', { ...configured, getAuthorizeUrl: () => null })
const resource = { name: 'user', tableName: 'users' }
const result = {}
for (const handler of ['oauthAuthorize', 'logInOAuth']) {
  const route = routes.find((r) => r.handler === handler)
  result[handler] = { path: '/api' + route.path, method: route.method }
}
const auth = handlers.oauthAuthorize()
const login = handlers.logInOAuth(resource)
for (const name of ['missing', 'disabled', provider]) {
  const cookies = {}
  const res = await auth(
    { params: { provider: name }, query: { redirect_to: '/signin' } },
    { cookie: (key, value, opts) => (cookies[key] = { value, ...opts }) },
  )
  result[name] = { res, cookies }
}
const cases = []
const body = { server: provider, code: 'invalid', state: 'correct' }
for (const b of [
  {},
  { ...body, state: 'wrong' },
  { ...body, server: 'missing' },
  body,
  { ...body, code: 'collision' },
  { ...body, code: 'factor' },
]) {
  setStore({
    updateById: async () => ({ affected: 1 }),
    findOne: async (table, criteria) =>
      criteria.some((c) => c.field === 'email')
        ? { id: 'one', emailVerified: true }
        : b.code === 'factor'
          ? {
              id: 'two',
              name: 'User',
              email: 'test@example.com',
              emailVerified: true,
              twoFactorEnabled: true,
            }
          : null,
  })
  const clear = []
  const response = await login(
    { body: b, cookies: { oauth_state: 'correct' } },
    { clearCookie: (name) => clear.push(name) },
  )
  cases.push({ body: b, response, clear })
}
console.log(JSON.stringify({ ...result, cases }))
