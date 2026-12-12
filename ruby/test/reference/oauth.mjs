import { setClient } from '@molecule/api-http'
const result = {}
const redirectUri = 'https://app.example/callback?test=1'
const proof = { state: 'value +/&', redirectUri, codeChallenge: 'example/sum' }
const user = {
  sub: 'sub',
  email_verified: true,
  picture: 'url',
  id: '123',
  name: 'First',
  username: 'handle',
  global_name: 'Name',
  login: 'login',
  avatar: 'a/b',
  avatar_url: 'https://example.test/a',
  bio: 'bio',
  email: 'one@example.test',
  verified: true,
  confirmed_at: '2024-02-29T13:02:01.050+00:00',
}
const emails = [
  { primary: true, email: 'no@example.test', verified: false },
  { email: 'second@example.test', verified: true },
  { primary: true, email: 'main@example.test', verified: true },
]
for (const id of ['github', 'gitlab', 'discord', 'slack', 'linkedin', 'facebook', 'twitter']) {
  const prefix = 'OAUTH_' + id.toUpperCase() + '_'
  for (const key of Object.keys(process.env)) if (key.startsWith(prefix)) delete process.env[key]
  const provider = await import('@molecule/api-oauth-' + id)
  const env = {
    APP_ORIGIN: 'https://app.example',
    [prefix + 'CLIENT_ID']: 'client name',
    [prefix + 'CLIENT_SECRET']: 'sample & fixture',
  }
  const urls = [provider.getAuthorizeUrl(proof)]
  Object.assign(process.env, env)
  for (const params of [
    proof,
    { state: 'abc' },
    { ...proof, codeChallengeMethod: 'plain' },
    { state: '  ' },
  ]) {
    try {
      urls.push(provider.getAuthorizeUrl(params))
    } catch (e) {
      urls.push(e.message)
    }
  }
  const tests = []
  const token = { access_token: 'example-token' }
  for (const answers of [
    [token, user, emails],
    [
      token,
      {
        ...user,
        profile_image_url: 'https://test.example/p_normal.png',
        description: 'description',
        picture: { data: { url: 'photo' } },
      },
      emails,
    ],
    [token, { ...user, picture: { data: { is_silhouette: true, url: 'hidden' } } }, emails],
    [{ httpError: { status: 400, data: { error: 'invalid_grant' } } }],
    [
      {
        httpError: {
          status: 400,
          data: { error: 'invalid_request', error_description: 'invalid authorization code' },
        },
      },
    ],
    [
      {
        httpError: {
          status: 400,
          data: { error: { type: 'OAuthException', code: 100, error_subcode: 36007 } },
        },
      },
    ],
    [{ httpError: { status: 401, data: { error: 'invalid_grant' } } }],
    [
      token,
      {
        sub: 's',
        given_name: 'First',
        family_name: 'Last',
        'https://slack.com/user_image_192': 'img',
      },
    ],
    [{ ok: false, error: 'invalid_client' }],
    [token, { ok: false, sub: 'one' }],
    [token, { id: 5 }, []],
    [token, { ...user, confirmed_at: '2025-02-29T00:00:00Z', verified: false }, null],
    [token, {}, []],
    [{ error: 'invalid_grant' }],
    [{ access_token: 'bad token' }],
    [token, { id: '   ' }],
    [token, { id: 'a', email: 'test@example.test' }, []],
  ]) {
    if (id === 'twitter' && answers[1]) answers[1] = { data: answers[1] }
    const calls = []
    const queue = [...answers]
    const respond = async (...args) => {
      calls.push(args)
      const data = queue.shift()
      if (data?.httpError)
        throw Object.assign(new Error('provider error'), { response: data.httpError })
      return { data }
    }
    setClient({ get: respond, post: respond })
    let value
    const args =
      tests.length === 0 ? ['synthetic-code', 'sample-verifier', redirectUri] : ['synthetic-code']
    try {
      value = await provider.verify(...args)
    } catch (e) {
      value = e.message
    }
    tests.push({ answers, args, calls, value })
  }
  result[id] = { urls, env, tests }
}
process.stdout.write(JSON.stringify(result))
