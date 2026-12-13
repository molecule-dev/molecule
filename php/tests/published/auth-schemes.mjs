import { text as readStdin } from 'node:stream/consumers'
import { authorization } from '@molecule/api-resource-user'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
import { setAsyncProvider } from '@molecule/api-jwt/session.js'
const { secret, token } = JSON.parse(await readStdin(process.stdin))
setAsyncProvider({
  verifyAsync: async (value) => provider.verify(value, { algorithms: ['HS256'] }, secret),
  decode: (value) => provider.decode(value),
})
const cases = []
for (const scheme of ['Bearer', 'Token', 'Session-Token', 'bad scheme']) {
  for (const label of ['Token', 'bEARer', 'Session-Token', 'invalid', 'malformed', 'cookie']) {
    const value =
      label === 'malformed' ? 'Bearer invalid' : label === 'cookie' ? '' : label + '   ' + token
    const req = { method: 'GET', headers: { authorization: value }, cookies: { token } }
    const res = { locals: {} }
    await authorization.verifyMiddleware({ scheme, shouldRefreshSession: () => false })(
      req,
      res,
      () => {},
    )
    cases.push({
      scheme,
      label,
      active: !!res.locals.session,
      echo: res.locals.authToken === token,
    })
  }
}
console.log(JSON.stringify(cases))
