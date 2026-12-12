import { handlers, routes } from '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import assert from 'node:assert/strict'
const user = JSON.parse(process.argv[2])
const { id } = user
const deleted = []
bond('analytics', { track: async (event) => deleted.push(event) })
bond('device', { deleteByUserId: async (key) => deleted.push(['devices', key]) })
setStore({
  findOne: async () => null,
  findById: async (table, key) => {
    assert.equal(key, id)
    return table === 'users'
      ? {
          ...user,
          passwordHash: 'protected',
          twoFactorSecret: 'private',
          stripeCustomerId: 'internal',
        }
      : {}
  },
  deleteById: async (table, key) => {
    deleted.push([table, key])
    return { affected: 1 }
  },
})
const resource = { name: 'user', tableName: 'users' }
const req = { params: { id } }
const res = { locals: { session: { userId: id } } }
const result = {}
for (const handler of ['read', 'del']) {
  const route = routes.find((r) => r.handler === handler)
  assert.deepEqual(route.middlewares, ['authSelf'])
  result[handler] = {
    path: '/api' + route.path.replace(':id', id),
    method: route.method,
    ...(await handlers[handler](resource)(req, res)),
  }
}
const login = handlers.logIn(resource)
const cases = []
for (const body of [
  { credentials: { email: 'a', password: 'x' } },
  { 'account[0]': { username: 'a', passwordResetToken: 'x' } },
  {},
  { email: null, credentials: { email: 'a', password: 'x' } },
  { user: [{ email: 'a', password: 'x' }] },
]) {
  cases.push([body, await login({ body }, res)])
}
console.log(
  JSON.stringify({
    ...result,
    deleted: deleted.filter((event) => event.name !== 'user.login_failed'),
    cases,
  }),
)
