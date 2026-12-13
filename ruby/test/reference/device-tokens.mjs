import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-device-auth-token'
import { readFileSync } from 'node:fs'
const pool = sqlite.createPool({ path: process.argv[2] })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
if (process.argv[3] === 'issue') {
  await db.query(
    "CREATE TABLE device_auth_tokens (id TEXT PRIMARY KEY,device_id TEXT NOT NULL,hashed_token TEXT UNIQUE NOT NULL,masked TEXT,scopes TEXT,last_used_at TEXT,last_used_ip TEXT,expires_at TEXT,created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),revoked_at TEXT,version INTEGER)",
  )
  const issued = await api.issueToken({
    device_id: 'alpha',
    prefix: 'dvt_live_',
    scopes: ['read', 'write'],
    expires_at: new Date('2099-01-02T03:04:05.321Z'),
  })
  const expired = await api.issueToken({ device_id: 'beta', expires_at: new Date(0) })
  const masks = ['hi', 'iot_test_DEMO1234', 'dvt_ABC_def', 'no-prefix'].map((v) => [
    v,
    api.maskPlaintextToken(v),
    api.hashPlaintextToken(v),
  ])
  const comparisons = [
    ['', ''],
    ['abc', 'abc'],
    ['a', 'a\0'],
    ['abc', 'abd'],
    ['é', 'é'],
  ].map(([a, b]) => [a, b, api.constantTimeEqual(a, b)])
  console.log(JSON.stringify({ issued, expired, masks, comparisons }))
} else {
  const { previous, rotated, fresh } = JSON.parse(readFileSync(0, 'utf8'))
  const used = await api.verifyToken(rotated)
  const list = await api.listTokens('alpha')
  const other = await api.verifyToken(fresh)
  await api.revokeToken(other.id)
  console.log(
    JSON.stringify({
      used,
      list,
      other,
      previous: await api.verifyToken(previous),
      revoked: await api.verifyToken(fresh),
    }),
  )
}
await pool.end()
