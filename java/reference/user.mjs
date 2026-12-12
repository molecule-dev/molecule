process.env.JWT_PRIVATE_KEY = 'unused-in-this-contract'
process.env.JWT_PUBLIC_KEY = 'unused-in-this-contract'
const { authorization, handlers, resource } = await import('@molecule/api-resource-user')
const { setProvider } = await import('@molecule/api-config')
setProvider({ get: (key, fallback) => process.env[key] ?? fallback })
const rows = []
for (const body of [
  {},
  { username: '!bad' },
  { username: '.bad', password: 'hello world' },
  { username: '_first', password: 'other' },
  { user: { password: 'nested' } },
  { password: 27 },
  { password: 'short' },
  { password: 'x'.repeat(1025) },
  { password: 'long enough', email: 'bad!' },
  { password: 'long enough', email: 'user@incomplete' },
  { password: 'long enough', email: 'user@example. org' },
]) {
  rows.push({ body, expected: await handlers.create(resource)({ body }, { locals: {} }) })
}
const cookies = []
for (const production of [false, true])
  for (const preview of [false, true]) {
    process.env.NODE_ENV = production ? 'production' : 'development'
    process.env.MOL_CROSS_SITE_COOKIES = preview ? '1' : '0'
    cookies.push({
      production,
      preview,
      token: authorization.getAuthCookieName('token'),
      session: authorization.getAuthCookieName('sessionId'),
      options: authorization.getAuthCookieOptions(),
    })
  }
const { authorizers } = await import('@molecule/api-resource-user')
const rate = await import('@molecule/api-rate-limit')
rate.setProvider((await import('@molecule/api-rate-limit-memory')).provider)
const attempts = []
const now = Date.now()
Date.now = () => now
for (let i = 0; i < 11; i++) {
  const body = {
    email: i % 2 ? '  Throttle@Example.invalid ' : 'throttle@example.invalid',
    password: 'x',
  }
  const row = { body, headers: {}, next: false }
  const res = {
    locals: {},
    setHeader(k, v) {
      row.headers[k] = v
    },
    status(code) {
      row.status = code
      return this
    },
    json(b) {
      row.error = b
    },
  }
  await authorizers.rateLimitAuth({ body, ip: '127.0.0.1' }, res, () => {
    row.next = true
  })
  attempts.push(row)
}
console.log(JSON.stringify({ rows, cookies, attempts, now }))
