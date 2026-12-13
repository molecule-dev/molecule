import { generateKeyPairSync } from 'node:crypto'
process.env.JWT_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export(
  { format: 'pem', type: 'pkcs8' },
)
delete process.env.JWT_PUBLIC_KEY
process.env.NODE_ENV = 'production'
process.env.JWT_ALGORITHM = 'RS256'
process.env.JWT_EXPIRES_TIME = '604800'
const { authorization: auth } = await import('@molecule/api-resource-user')
const { setProvider } = await import('@molecule/api-jwt')
setProvider((await import('@molecule/api-jwt-jsonwebtoken')).provider)
const config = await import('@molecule/api-config')
const env = {
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://trusted.example/app',
  SITE_ORIGIN: 'https://site.example',
}
config.setProvider({ get: (key) => env[key], has: (key) => key in env })
const { bond } = await import('@molecule/api-bond')
bond(
  'logger',
  Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map((name) => [name, () => {}])),
)
const response = () => ({
  locals: {},
  cookies: [],
  cookie(name, value, opts) {
    this.cookies.push({ name, ...opts })
  },
  setHeader(name, value) {
    this.scheme = value.split(' ')[0]
  },
})
const session = { userId: 'user', deviceId: 'device', id: 'session' }
const token = await auth.setAsync({}, response(), session)
if (!token) throw new Error('npm signing failed')
const rows = []
for (const scheme of ['Bearer', 'Token', 'Custom', 'not valid']) {
  process.env.AUTH_SCHEME = scheme
  for (const preview of ['0', '1']) {
    env.MOL_CROSS_SITE_COOKIES = preview
    const res = response()
    await auth.setAsync({}, res, session)
    const sources = []
    for (const [method, site, origin, header] of [
      ['POST', 'same-origin'],
      ['GET', 'cross-site'],
      ['POST', 'cross-site'],
      ['POST', 'same-site', 'https://untrusted.example'],
      ['POST', 'cross-site', 'https://trusted.example'],
      ['DELETE', 'cross-site', 'https://site.example'],
      ['PATCH', 'none'],
      ['PUT'],
      ['POST', 'cross-site', null, 'bearer'],
      ['POST', 'cross-site', null, 'Token'],
      ['POST', 'cross-site', null, 'Custom'],
      ['POST', 'cross-site', null, 'Other'],
    ]) {
      const r = response()
      await auth.verifyMiddleware()(
        {
          method,
          headers: {
            'sec-fetch-site': site,
            origin,
            authorization: header ? header + '  ' + token : undefined,
          },
          cookies: { [auth.getAuthCookieName('token')]: token },
        },
        r,
        () => {},
      )
      sources.push([method, site, origin, header, r.locals.authSessionSource ?? null])
    }
    rows.push({ scheme, preview, auth: res.scheme, cookies: res.cookies, sources })
  }
}
console.log(JSON.stringify(rows))
