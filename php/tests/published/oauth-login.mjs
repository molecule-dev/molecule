import { bond } from '@molecule/api-bond'
import { simpleProvider } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { handlers, resource } from '@molecule/api-resource-user'
simpleProvider.addTranslations('en', en)
bond('config', {
  get: (key, fallback) =>
    ({ APP_ORIGIN: 'https://app.example.test', NODE_ENV: 'test' })[key] ?? fallback,
})
const rows = []
bond('oauth', 'fixture', {
  getAuthorizeUrl: (opts) => 'https://example.test/start?' + new URLSearchParams(opts),
  verify: async () => null,
})
bond('oauth', 'empty', { getAuthorizeUrl: () => null })
for (const [provider, path] of [
  ['missing', ''],
  ['empty', ''],
  ['fixture', '/return'],
  ['fixture', '//outside.test'],
  ['fixture', '/bad\\path'],
]) {
  const cookies = {}
  const response = await handlers.oauthAuthorize()(
    { params: { provider }, query: { redirect_to: path } },
    {
      cookie: (key, value, options) => {
        cookies[key] = { value, options }
      },
    },
  )
  rows.push({ provider, path, cookies, response })
}
const errors = []
for (const body of [
  {},
  { server: 'fixture', code: 1 },
  { server: 'fixture', code: 'x' },
  { server: 'fixture', code: 'x', state: 'wrong' },
  { server: 'absent', code: 'x', state: 'valid' },
  { server: 'fixture', code: 'x', state: 'valid' },
]) {
  const clear = []
  const response = await handlers.logInOAuth(resource)(
    { body, cookies: { oauth_state: 'valid' } },
    { clearCookie: (name) => clear.push(name) },
  )
  errors.push({ body, response, clear: [...new Set(clear)] })
}
process.stdout.write(JSON.stringify({ rows, errors }))
