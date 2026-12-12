import { setClient } from '@molecule/api-http'
const name = process.argv[2]
const prefix = 'OAUTH_' + name.toUpperCase() + '_'
const config = { CLIENT_ID: 'fixture-client', CLIENT_SECRET: 'fixture-secret' }
for (const key of ['CLIENT_ID', 'CLIENT_SECRET', 'USER_URL', 'TOKEN_URL', 'AUTHORIZE_URL']) {
  delete process.env[prefix + key]
  if (config[key]) process.env[prefix + key] = config[key]
}
const provider = await import('@molecule/api-oauth-' + name)
const requests = []
const responses = []
const send = (method, url, body, options) => {
  const headers = new Headers(options.headers)
  requests.push({
    method,
    url,
    body,
    authorization: headers.get('authorization'),
    timeout: options.timeout,
    redirect: options.redirect,
  })
  const [status, data] = responses.shift()
  if (status !== 200)
    throw Object.assign(new Error('request rejected'), { response: { status, data } })
  return { status, data }
}
setClient({
  post: async (url, body, opts) => send('POST', url, body, opts),
  get: async (url, opts) => send('GET', url, null, opts),
})
const options = {
  redirectUri: 'https://example.test/return?via=oauth',
  state: 'test / état',
  codeChallenge: 'example-challenge',
}
const url = provider.getAuthorizeUrl(options)
const failure = async (fn) => {
  try {
    await fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Failure expected')
}
const stateError = await failure(() => provider.getAuthorizeUrl({ state: '  ' }))
const profiles = [
  {
    id: '123',
    sub: 'abc',
    name: 'Test User',
    username: 'test',
    email: 'case@example.test',
    verified: true,
    email_verified: true,
    picture:
      name === 'facebook'
        ? { data: { url: 'https://example.test/avatar' } }
        : 'https://example.test/avatar',
    avatar: 'profile/1',
    profile_image_url: 'https://example.test/image_normal.png',
    description: 'Blurb',
    global_name: 'Test',
  },
  {
    id: 'fallback',
    sub: 'fallback',
    given_name: 'First',
    family_name: 'Last',
    verified_email: true,
    email_verified: 'true',
    email: 'fallback@example.test',
    'https://slack.com/user_image_192': 'https://example.test/small',
  },
  { id: 'minimal', sub: 'minimal' },
]
const valid = [200, { access_token: 'fixture-token' }]
const wrap = (data) => (name === 'twitter' ? { data } : data)
const replies = profiles.flatMap((p) => [valid, [200, wrap(p)]])
replies.push(
  [200, {}],
  [400, { error: 'invalid_grant' }],
  valid,
  [200, wrap({ id: 42, sub: 42 })],
  [200, { access_token: 'not valid' }],
)
responses.push(...replies)
const verify = () => provider.verify('fixture-code', 'fixture-verifier', options.redirectUri)
const results = []
for (let i = 0; i < 5; i++) results.push(await verify())
const errors = [await failure(verify), await failure(verify)]
console.log(
  JSON.stringify({ config, options, url, stateError, replies, results, errors, requests }),
)
