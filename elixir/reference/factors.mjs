import { handlers, routes } from '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import assert from 'node:assert/strict'
const epoch = 1800000001
Date.now = () => epoch * 1000
const secret = provider.generateSecret()
bond('two-factor', { ...provider, generateSecret: () => secret })
bond('config', { get: () => 'App' })
bond('analytics', { track: async () => {} })
const state = { users: { id: 'demo' }, usersSecrets: {} }
setStore({
  findById: async (table) => state[table],
  updateById: async (table, id, changes) => Object.assign(state[table], changes),
  updateMany: async (table, where, changes) => {
    Object.assign(state[table], changes)
    return { affected: 1 }
  },
})
const route = routes.find((r) => r.handler === 'verifyTwoFactor')
assert.deepEqual(route.middlewares, ['authSelf', 'rateLimitTwoFactor'])
const change = handlers.verifyTwoFactor({ name: 'user', tableName: 'users' })
const codes = [0, 1, 2].map((n) => generateSync({ secret, epoch: epoch + n * 30 }))
const cases = []
for (const body of [
  {},
  { action: 'enable' },
  { action: 'enable', token: 'x' },
  { action: 'disable', token: 'x' },
  { action: 'setup' },
  { action: 'enable', token: 'bad' },
  { action: 'enable', token: codes[0] },
  { action: 'disable', token: codes[0] },
]) {
  const result = await change({ params: { id: 'demo' }, body })
  cases.push([body, result])
}
console.log(JSON.stringify({ route, codes, cases, secret, epoch }))
