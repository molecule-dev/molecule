import { text as readStdin } from 'node:stream/consumers'
import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'
import { setProvider as passwordProvider } from '@molecule/api-password'
import { setProvider, simpleProvider, addTranslations } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
setProvider(simpleProvider)
addTranslations('en', en)
const { secret, id } = JSON.parse(await readStdin(process.stdin))
const account = { id, username: 'factor' }
const secrets = { id, passwordHash: 'fixture' }
const row = (table) => (table === 'users' ? account : secrets)
setStore({
  findOne: () => account,
  findById: (table) => row(table),
  updateById: (table, _id, data) => {
    Object.assign(row(table), data)
    return { affected: 1 }
  },
  updateMany: (table, conditions, data) => {
    if (
      !conditions.every(({ field, operator, value }) =>
        operator === 'is_null'
          ? row(table)[field] == null
          : operator === '<'
            ? row(table)[field] < value
            : row(table)[field] === value,
      )
    )
      return { affected: 0 }
    Object.assign(row(table), data)
    return { affected: 1 }
  },
})
bond('config', { get: (_, fallback) => fallback })
bond('two-factor', { ...provider, generateSecret: () => secret })
passwordProvider({ compare: async () => true })
const epoch = 1800000015
Date.now = () => epoch * 1000
const result = []
async function invoke(body, name = 'verifyTwoFactor') {
  const { statusCode, body: response } = await handlers[name]({ tableName: 'users' })({
    body,
    params: { id },
  })
  if (body.action === 'setup') delete response.QRImageUrl
  result.push({ name, body, statusCode, response })
}
const current = generateSync({ secret, epoch })
const next = generateSync({ secret, epoch: epoch + 30 })
const last = generateSync({ secret, epoch: epoch + 60 })
for (const body of [
  {},
  { action: 'invalid' },
  { action: 'enable' },
  { action: 'disable', token: 123 },
  { action: 'enable', token: current },
  { action: 'disable', token: current },
  { action: 'setup' },
  { action: 'enable', token: 'bad' },
  { action: 'enable', token: current },
  { action: 'disable', token: current },
])
  await invoke(body)
for (const twoFactorToken of [undefined, 1234, 'wrong', current])
  await invoke({ username: account.username, password: 'fixture', twoFactorToken }, 'logIn')
Date.now = () => (epoch + 60) * 1000
await invoke({ action: 'disable', token: last })
console.log(JSON.stringify({ result, next }))
