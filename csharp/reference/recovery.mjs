import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider as passwordProvider } from '@molecule/api-password'
import { setProvider, simpleProvider, addTranslations } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
setProvider(simpleProvider)
addTranslations('en', en)
process.env.SITE_ORIGIN = 'https://app.example.org'
process.env.APP_NAME = 'Portal'
bond('config', {
  get: (key, fallback) =>
    ({ SITE_ORIGIN: process.env.SITE_ORIGIN, APP_NAME: process.env.APP_NAME })[key] ?? fallback,
})
const email = 'case+1@example.org',
  id = '23585ffb-90cd-434f-a9e6-44064ef69aa5'
const account = { id, email }
const secrets = { id }
let message
setStore({
  findOne: (table, [{ field, value }]) => {
    const row = table === 'users' ? account : secrets
    return row[field] === value ? row : null
  },
  updateById: (_table, _id, data) => {
    Object.assign(secrets, data)
    return { affected: 1 }
  },
  updateMany: (_table, conditions, data) => {
    if (!conditions.every(({ field, value }) => secrets[field] === value)) return { affected: 0 }
    Object.assign(secrets, data)
    return { affected: 1 }
  },
  deleteById: async () => ({ affected: 1 }),
})
passwordProvider({ hash: async () => 'hashed' })
const resource = { tableName: 'users' }
const result = []
async function invoke(name, body) {
  const { statusCode, body: response } = await handlers[name](resource)({ body, params: { id } })
  result.push({ name, body, statusCode, response })
}
await invoke('forgotPassword', {})
await invoke('forgotPassword', { email })
bond('email', {
  sendMail: async (mail) => {
    message = mail
  },
})
await invoke('forgotPassword', { email: 'unknown@example.org' })
assert.equal(message, undefined)
await invoke('forgotPassword', { email: email.toUpperCase() })
const token = message.text.match(/[0-9a-f]{64}/)[0]
assert.equal(secrets.passwordResetToken, createHash('sha256').update(token).digest('hex'))
const password = 'replacement'
for (const body of [
  [],
  {},
  { token: 12 },
  { token },
  { token, password: 1 },
  { token, password: 'short' },
  { token, password: 'a'.repeat(1025) },
  { token: 'invalid', password },
  { token, password },
  { token, password },
])
  await invoke('resetPassword', body)
await invoke('del', {})
process.stdout.write(JSON.stringify({ result, message, id }).replaceAll(token, 'TOKEN'))
