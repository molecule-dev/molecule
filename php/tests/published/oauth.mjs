import { setClient } from '@molecule/api-http'
const name = process.argv[2]
const prefix = 'OAUTH_' + name.toUpperCase() + '_'
const config = { CLIENT_ID: 'fixture-client', CLIENT_SECRET: 'fixture-secret' }
for (const key of [
  'CLIENT_ID',
  'CLIENT_SECRET',
  'USER_URL',
  'TOKEN_URL',
  'AUTHORIZE_URL',
  'EMAILS_URL',
]) {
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
if (['github', 'gitlab'].includes(name))
  profiles.push(
    {
      id: 42,
      login: 'octo',
      username: 'runner',
      bio: 'Bio',
      avatar_url: 'https://example.test/a',
      email: 'account@example.test',
      confirmed_at: '2024-02-29T13:13:14.001+01:00',
    },
    { id: 1, email: 'bad@example.test', confirmed_at: '2025-02-29T13:13:14Z' },
  )
const valid = [200, { access_token: 'fixture-token' }]
const wrap = (data) => (name === 'twitter' ? { data } : data)
const addresses = [
  [403, {}],
  [200, []],
  [200, [{ email: 'bad@example.test', verified: false, primary: true }]],
  [
    200,
    [
      { email: 'alt@example.test', verified: true },
      { email: 'primary@example.test', verified: true, primary: true },
    ],
  ],
  [200, [{ email: 'only@example.test', verified: true }]],
]
const replies = profiles.flatMap((p, i) => [
  valid,
  [200, wrap(p)],
  ...(name === 'github' ? [addresses[i]] : []),
])
replies.push(
  [200, {}],
  name === 'github' ? [200, { error: 'bad_verification_code' }] : [400, { error: 'invalid_grant' }],
  valid,
  [200, wrap({ id: ['github', 'gitlab'].includes(name) ? -1 : 42, sub: 42 })],
  [200, { access_token: 'not valid' }],
)
responses.push(...replies)
const verify = () => provider.verify('fixture-code', 'fixture-verifier', options.redirectUri)
const results = []
for (let i = 0; i < profiles.length + 2; i++) results.push(await verify())
const errors = [await failure(verify), await failure(verify)]
console.log(
  JSON.stringify({ config, options, url, stateError, replies, results, errors, requests }),
)
