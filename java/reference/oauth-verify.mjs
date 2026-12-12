import * as http from '@molecule/api-http'
import * as bond from '@molecule/api-bond'
for (const key of Object.keys(process.env))
  if (key.startsWith('OAUTH_') || key === 'APP_ORIGIN') delete process.env[key]
const rows = []
const warnings = []
const logger = {
  warn: () => warnings.push('warn'),
  error: () => warnings.push('error'),
  debug() {},
  info() {},
}
bond.bond('logger', logger)
const servers = [
  'github',
  'discord',
  'google',
  'gitlab',
  'facebook',
  'twitter',
  'slack',
  'linkedin',
  'microsoft',
]
const complete = {
  id: '42',
  sub: 'id 2',
  login: 'developer',
  username: 'reader',
  name: 'Full Name',
  global_name: 'Nickname',
  mail: 'user@example.invalid',
  displayName: 'User Name',
  avatar: 'avatar',
  picture: 'image.jpg',
  bio: 'About',
  description: 'Short',
  profile_image_url: 'photo_normal.jpg',
  avatar_url: 'avatar.png',
  email: 'demo@example.invalid',
  email_verified: true,
  verified: true,
  confirmed_at: '2025-11-18T21:40:00Z',
}
for (const server of servers) {
  const prefix = 'OAUTH_' + server.toUpperCase() + '_'
  process.env[prefix + 'CLIENT_ID'] = 'fixture'
  process.env[prefix + 'CLIENT_SECRET'] = 'example'
  const api = await import('@molecule/api-oauth-' + server)
  for (const [index, profile] of [
    complete,
    { id: '22', sub: 'abc' },
    {
      ...complete,
      email_verified: false,
      verified: false,
      confirmed_at: '2025-02-29T00:00:00Z',
      picture: { data: { url: 'photo' } },
    },
    { id: 23, sub: 23 },
    {
      id: 'xyz',
      sub: 'abc',
      given_name: 'First',
      family_name: 'Last',
      email: 'name@example.invalid',
      verified_email: true,
    },
    { id: '', sub: '' },
    {},
    complete,
    complete,
  ].entries()) {
    const calls = []
    http.setClient({
      get(url, opts) {
        return this.request(url, { ...opts, method: 'GET' })
      },
      post(url, body, opts) {
        return this.request(url, { ...opts, method: 'POST', body })
      },
      async request(url, options) {
        const token = options.method === 'POST'
        const data = token
          ? index === 7
            ? {}
            : { access_token: 'fixture-token', token_type: 'Bearer', ok: true }
          : url.endsWith('emails')
            ? index === 0
              ? [{ primary: true, email: 'primary@example.invalid', verified: true }]
              : []
            : server === 'twitter'
              ? { data: profile }
              : profile
        calls.push({ url, options, data })
        return { status: 200, data, headers: {} }
      },
    })
    let result = null,
      failed = false
    try {
      result = await api.verify(
        'code +',
        index === 8 ? undefined : 'test-proof',
        index === 8 ? undefined : 'https://demo.test/return',
      )
    } catch {
      failed = true
    }
    rows.push({ server, index, calls, result, failed })
  }
}
console.log(JSON.stringify(rows))
