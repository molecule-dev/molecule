import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import { setProvider } from '@molecule/api-two-factor'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import assert from 'node:assert/strict'
process.env.JWT_PRIVATE_KEY = 'unused-in-this-contract'
process.env.JWT_PUBLIC_KEY = 'unused-in-this-contract'
const { handlers, resource } = await import('@molecule/api-resource-user')
const config = await import('@molecule/api-config')
config.setProvider({ get: (k, d) => d })
const db = new DatabaseSync(':memory:')
db.exec(
  "create table users(id text primary key,username text,twoFactorEnabled int,updatedAt text); create table usersSecrets(id text primary key,pendingTwoFactorSecret text,twoFactorSecret text,lastTwoFactorTimeStep int,updatedAt text); insert into users(id,username) values ('id','alice');insert into usersSecrets(id) values ('id')",
)
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    const params = args.map((a) => (typeof a === 'boolean' ? Number(a) : a))
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...params).changes }
    const rows = stmt.all(...params)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
setProvider(provider)
const verify = handlers.verifyTwoFactor(resource)
let epoch = 1720000011
Date.now = () => epoch * 1000
const rows = []
const secret = readFileSync(0, 'utf8')
const setup = await verify({ params: { id: 'id' }, body: { action: 'setup' } })
assert.equal(setup.statusCode, 200)
assert.ok(setup.body.keyUrl.includes('alice'))
db.prepare('update usersSecrets set pendingTwoFactorSecret=?').run(secret)
const enable = generateSync({ secret, epoch })
for (const body of [
  { action: 'enable', token: enable },
  { action: 'disable', token: enable },
  { action: 'disable', token: generateSync({ secret, epoch: epoch + 30 }) },
  { action: 'enable', token: '123456' },
  { action: 'enable' },
  { action: 'disable', token: '123456' },
  { action: 'disable', token: 1 },
  {},
]) {
  const expected = await verify({ params: { id: 'id' }, body })
  rows.push({ body, expected })
}
assert.equal(rows[0].expected.statusCode, 200)
assert.equal(rows[1].expected.statusCode, 403)
assert.equal(rows[2].expected.statusCode, 200)
console.log(JSON.stringify(rows))
