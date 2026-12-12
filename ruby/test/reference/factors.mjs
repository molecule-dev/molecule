import { setProvider as config } from '@molecule/api-config'
config({ get: (key, fallback) => fallback })
import { handlers, authorizers } from '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import { setProvider as password } from '@molecule/api-password'
import { setProvider as twoFactor } from '@molecule/api-two-factor'
import { provider } from '@molecule/api-two-factor-otplib'
import { setProvider as rateLimit } from '@molecule/api-rate-limit'
import { provider as memory } from '@molecule/api-rate-limit-memory'
import { generateSync } from 'otplib'
let epoch = 1787845249
Date.now = () => epoch * 1000
const user = { id: 'u', email: 'user@example.test', username: 'user@example.test' }
const secrets = { id: 'u', passwordHash: 'sample' }
const row = (table) => (table === 'users' ? user : secrets)
setStore({
  findById: async (table) => row(table),
  findOne: async (table) => row(table),
  updateById: async (table, id, data) => Object.assign(row(table), data),
  updateMany: async (table, where, data) => {
    Object.assign(row(table), data)
    return { affected: 1 }
  },
})
twoFactor(provider)
password({ compare: async () => true })
rateLimit(memory)
const resource = { name: 'User', tableName: 'users' }
const verify = handlers.verifyTwoFactor(resource)
const login = handlers.logIn(resource)
const action = (action, token) => verify({ params: { id: 'u' }, body: { action, token } })
const challenge = (twoFactorToken) =>
  login({ body: { email: user.email, password: 'sample', twoFactorToken } }, {})
const errors = [
  await action('enable'),
  await action('enable', '123456'),
  await action('disable', '123456'),
  await action('invalid'),
]
const {
  body: { secret },
} = await action('setup')
const token = generateSync({ secret, epoch })
const enabled = await action('enable', token)
const nested = await login({ body: { credentials: { email: user.email, password: 'sample' } } }, {})
const missing = await challenge()
const replay = await challenge(token)
const malformed = await challenge(123)
epoch += 60
const disabled = await action('disable', generateSync({ secret, epoch }))
const quotas = []
for (let i = 0; i < 11; i++) {
  const headers = {}
  const response = {
    locals: {},
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    status(statusCode) {
      this.statusCode = statusCode
      return this
    },
    json(body) {
      this.body = body
    },
  }
  await authorizers.rateLimitAuth(
    { body: { email: 'other@example.test' }, ip: '127.0.0.1' },
    response,
    () => {},
  )
  quotas.push({ headers, statusCode: response.statusCode, body: response.body })
}
console.log(
  JSON.stringify({ nested, errors, enabled, missing, replay, malformed, disabled, epoch, quotas }),
)
