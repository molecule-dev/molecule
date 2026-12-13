import { handlers, routes } from '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const [email, appName, origin, from] = process.argv.slice(2)
const config = { APP_NAME: appName, SITE_ORIGIN: origin, EMAIL_FROM: from }
bond('config', { get: (key, fallback) => config[key] || fallback })
bond('analytics', { track: async () => {} })
let message, digest
setStore({
  findOne: async (table, criteria) =>
    table === 'users' && criteria[0].value === email.toLowerCase()
      ? { id: 'demo', email: email.toLowerCase() }
      : null,
  updateById: async (table, id, changes) => {
    digest = changes.passwordResetToken
  },
})
const resource = { name: 'user', tableName: 'users' }
const result = {}
for (const handler of ['forgotPassword', 'resetPassword']) {
  const route = routes.find((r) => r.handler === handler)
  assert.equal(route.method, 'post')
  result[handler] = '/api' + route.path
}
const forgot = handlers.forgotPassword(resource)
const reset = handlers.resetPassword(resource)
const checks = []
for (const body of [{}, { email }])
  checks.push([result.forgotPassword, body, await forgot({ body })])
bond('email', {
  sendMail: async (m) => {
    message = m
  },
})
for (const body of [{ email: 'unknown@example.test' }, { email }])
  checks.push([result.forgotPassword, body, await forgot({ body })])
for (const body of [
  {},
  { token: 'invalid' },
  { token: 'invalid', password: 'short' },
  { token: 'invalid', password: 'x'.repeat(1025) },
  { token: 'invalid', password: 'x'.repeat(73) },
  { token: 'invalid', password: 'abcdefgh' },
])
  checks.push([result.resetPassword, body, await reset({ body })])
const token = message.text.match(/[0-9a-f]{64}/)[0]
assert.equal(digest, createHash('sha256').update(token).digest('hex'))
console.log(JSON.stringify({ checks, message, token, ...result }))
