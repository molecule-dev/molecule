import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider, simpleProvider, addTranslations } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
setProvider(simpleProvider)
addTranslations('en', en)
process.env.APP_ORIGIN = 'https://app.example'
process.env.NODE_ENV = 'development'
delete process.env.MOL_CROSS_SITE_COOKIES
delete process.env.OAUTH_REQUIRE_STATE
bond('config', { get: (key, fallback) => process.env[key] ?? fallback })
let profile
let calls
const rows = []
bond('oauth', 'google', {
  verify: async (...args) => {
    calls.push(args)
    return profile
  },
})
const email = 'case@example.org'
setStore({
  findOne: (_, conditions) =>
    conditions[0].field === 'email'
      ? { email, emailVerified: true }
      : profile?.oauthId === 'secured'
        ? { id: 'one', email, twoFactorEnabled: true }
        : null,
  updateById: () => ({ affected: 1 }),
})
const input = { server: 'google', code: 'fixture', state: 'match', codeVerifier: 'fallback' }
const cookies = { oauth_state: 'match', oauth_verifier: 'cookie', oauth_redirect: '/return' }
async function run(body, jar = cookies, data = null) {
  profile = data
  calls = []
  const cleared = []
  const response = await handlers.logInOAuth({ tableName: 'users' })(
    { body, cookies: jar },
    { clearCookie: (name, options) => cleared.push({ name, options }) },
  )
  rows.push({ body, jar, data, cleared, calls, response })
}
for (const body of [
  {},
  { server: 'google' },
  { code: 'bad' },
  { ...input, code: 5 },
  { ...input, state: false },
  { ...input, state: 'invalid' },
  { ...input, server: 'unknown' },
  input,
])
  await run(body)
await run(input, {})
for (const redirect of ['//outside.example', 'https://other.example', '/a\\b', '/safe'])
  await run(input, { oauth_state: 'match', oauth_redirect: redirect })
for (const oauthId of ['collision', 'secured'])
  await run(input, cookies, { oauthId, oauthServer: 'google', email, emailVerified: true })
console.log(JSON.stringify(rows))
