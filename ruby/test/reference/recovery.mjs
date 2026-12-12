import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider as config } from '@molecule/api-config'
import { setProvider as password } from '@molecule/api-password'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const env = { APP_NAME: 'Sample', SITE_ORIGIN: 'https://app.example.test' }
config({ get: (key, fallback) => env[key] ?? fallback })
const user = { id: 'sample', email: 'user@example.test' }
const secrets = { id: user.id }
let revoked = false
setStore({
  findOne: async (table, where) => {
    const row = table === 'users' ? user : secrets
    return where.every(({ field, value }) => row[field] === value) ? row : null
  },
  updateById: async (table, id, data) => Object.assign(secrets, data),
  updateMany: async (table, where, data) => {
    if (!where.every(({ field, value }) => secrets[field] === value)) return { affected: 0 }
    Object.assign(secrets, data)
    return { affected: 1 }
  },
})
password({ hash: async () => 'digest' })
bond('device', {
  deleteByUserId: async (id) => {
    revoked = id === user.id
  },
})
const resource = { name: 'User', tableName: 'users' }
const forgot = handlers.forgotPassword(resource)
const reset = handlers.resetPassword(resource)
const trace = []
async function record(action, body) {
  const result = await (action === 'forgot' ? forgot : reset)({ body })
  trace.push([action, body, result])
}
await record('forgot', {})
await record('forgot', { email: user.email })
let mail
bond('email', {
  sendMail: async (msg) => {
    mail = msg
  },
})
await record('forgot', { email: 'unknown@example.test' })
assert.equal(mail, undefined)
await record('forgot', { email: 'USER@example.test' })
const token = mail.text.match(/[0-9a-f]{64}/)[0]
assert.equal(secrets.passwordResetToken, createHash('sha256').update(token).digest('hex'))
for (const body of [
  {},
  { token },
  { token, password: 'short' },
  { token, password: 'x'.repeat(1025) },
  { token: 'invalid', password: 'replacement' },
  { token, password: 'replacement' },
  { token, password: 'replacement' },
])
  await record('reset', body)
assert(revoked)
console.log(JSON.stringify({ env, mail, trace }).replaceAll(token, '<TOKEN>'))
