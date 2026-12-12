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
for (const id of ['github', 'gitlab', 'discord', 'slack', 'linkedin']) {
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
    const calls = []
    const queue = [...answers]
    const respond = async (...args) => {
      calls.push(args)
      return { data: queue.shift() }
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
