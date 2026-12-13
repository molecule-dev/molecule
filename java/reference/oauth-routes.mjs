process.env.JWT_PRIVATE_KEY = 'unused-in-this-contract'
process.env.JWT_PUBLIC_KEY = 'unused-in-this-contract'
const { handlers, resource } = await import('@molecule/api-resource-user')
const { setProvider } = await import('@molecule/api-config')
const { bondNamed } = await import('@molecule/api-bond')
setProvider({
  get: (key, fallback) =>
    ({ NODE_ENV: 'development', APP_ORIGIN: 'https://app.example' })[key] ?? fallback,
})
const cases = []
let row
bondNamed('oauth', 'test', {
  getAuthorizeUrl: ({ redirectUri, state, codeChallenge, codeChallengeMethod }) => {
    row.redirectUri = redirectUri
    row.method = codeChallengeMethod
    return `https://login.example/?state=${state}&challenge=${codeChallenge}`
  },
  verify: async (...args) => {
    row.verify = args
    return null
  },
})
bondNamed('oauth', 'disabled', { getAuthorizeUrl: () => null })
for (const [provider, path] of [
  ['unknown', ''],
  ['disabled', ''],
  ...[
    '',
    '/settings?next=a+b',
    '//example.org',
    '/\\foo',
    'https://example.org',
    '/path with space',
  ].map((path) => ['test', path]),
]) {
  row = { provider, path, cookies: {} }
  row.expected = await handlers.oauthAuthorize()(
    { params: { provider }, query: { redirect_to: path } },
    {
      cookie: (name, value, options) => {
        row.cookies[name] = { value, options }
      },
    },
  )
  cases.push(row)
}
const base = {
  server: 'test',
  code: 'callback',
  state: 'real',
  codeVerifier: 'fallback',
  redirect_uri: 'https://other.invalid',
}
for (const [body, cookies] of [
  [{}, {}],
  [{ server: 'test', code: 1 }, {}],
  [base, {}],
  [base, { oauth_state: 'fake' }],
  [{ ...base, server: 'absent' }, { oauth_state: 'real' }],
  [base, { oauth_state: 'real', oauth_verifier: 'override', oauth_redirect: '/profile' }],
  [base, { oauth_state: 'real', oauth_redirect: '//other.invalid' }],
]) {
  row = { body, cookies, clear: [] }
  row.expected = await handlers.logInOAuth(resource)(
    { body, cookies },
    { locals: {}, clearCookie: (name) => row.clear.push(name) },
  )
  cases.push(row)
}
console.log(JSON.stringify(cases))
