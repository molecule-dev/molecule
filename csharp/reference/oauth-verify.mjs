import { setClient } from '@molecule/api-http'
import { bond } from '@molecule/api-bond'
const silent = () => {}
bond('logger', { debug: silent, info: silent, warn: silent, error: silent })
const rows = []
const profile = {
  sub: 'u1',
  id: 'u2',
  name: 'Sample',
  username: 'handle',
  login: 'git',
  email: 'case@example.org',
  verified: true,
  email_verified: true,
  confirmed_at: '2025-01-01T00:00:00Z',
  global_name: 'Display',
  description: 'Note',
  bio: 'more',
  avatar: 'h',
  avatar_url: 'https://example.org/photo',
  profile_image_url: 'image_normal',
  picture: 'photo',
}
for (const name of [
  'google',
  'discord',
  'facebook',
  'twitter',
  'github',
  'gitlab',
  'linkedin',
  'slack',
]) {
  const prefix = 'OAUTH_' + name.toUpperCase() + '_'
  for (const field of ['USER_URL', 'TOKEN_URL', 'EMAILS_URL']) delete process.env[prefix + field]
  process.env[prefix + 'CLIENT_ID'] = 'fixture id'
  process.env[prefix + 'CLIENT_SECRET'] = 'test&value'
  const { verify } = await import('@molecule/api-oauth-' + name)
  const success = { access_token: 'issued' }
  const addresses = [
    { verified: true, email: 'other@example.org' },
    { verified: true, email: 'primary@example.org', primary: true },
  ]
  async function run(token, user, emails = []) {
    const requests = []
    if (name === 'twitter') user = { data: user }
    setClient({
      post: async (url, body, options) => {
        requests.push({ url, body, options })
        return { data: token }
      },
      get: async (url, options) => {
        requests.push({ url, options })
        return { data: requests.length === 2 ? user : emails }
      },
    })
    let outcome
    try {
      outcome = { result: await verify('code+1', 'verifier', 'https://app.example/callback') }
    } catch (error) {
      outcome = { error: error.message }
    }
    for (const request of requests)
      request.options.headers = Object.fromEntries(new Headers(request.options.headers))
    rows.push({ name, token, user, emails, requests, outcome })
  }
  await run(success, profile, addresses)
  await run(success, profile)
  for (const user of [
    { id: '42', sub: '43' },
    { id: 21, sub: 22 },
    {},
    { id: ' ', sub: ' ' },
    {
      ...profile,
      email_verified: 'true',
      verified: 1,
      confirmed_at: '2024-02-31T12:15:00Z',
      picture: { data: { url: 'photo' } },
    },
    {
      id: 'a',
      sub: 'b',
      given_name: 'First',
      family_name: 'Last',
      verified_email: true,
      email: 'a@example.org',
      'https://slack.com/user_image_512': 'image',
    },
    { ...profile, ok: false },
  ])
    await run(success, user)
  for (const token of [
    {},
    { error: 'invalid_grant' },
    { access_token: 'bad value' },
    { access_token: 42 },
    { ok: false, access_token: 'issued' },
  ])
    await run(token, profile)
}
process.stdout.write(JSON.stringify(rows))
