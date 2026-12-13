import { text as readStdin } from 'node:stream/consumers'
import * as tokens from '@molecule/api-resource-device-auth-token'
import { setStore } from '@molecule/api-database'
const { plaintext, device } = JSON.parse(await readStdin(process.stdin))
const rows = []
setStore({
  create: (table, item) => {
    const row = { ...item, id: String(rows.length), created_at: new Date() }
    rows.push(row)
    return { data: row, affected: 1 }
  },
  updateById: (table, id, fields) => Object.assign(rows[Number(id)], fields),
  findById: (table, id) => rows[Number(id)],
  findOne: (table, [{ value }]) => rows.find((r) => r.hashed_token === value),
  findMany: (table, { where: [{ value }] }) => rows.filter((r) => r.device_id === value).reverse(),
})
const issued = await tokens.issueToken({
  device_id: device,
  scopes: ['read', 'write'],
  prefix: 'custom_',
})
const verify = async (s) => !!(await tokens.verifyToken(s))
const checks = [await verify(issued.plaintext), await verify(issued.plaintext + '!')]
await tokens.recordTokenUse(issued.token.id, '192.0.2.1')
await tokens.recordTokenUse(issued.token.id, '')
const rotated = await tokens.rotateToken(issued.token.id)
checks.push(await verify(issued.plaintext), await verify(rotated.plaintext))
const before = await tokens.listTokens(device)
await tokens.revokeToken(rotated.token.id)
const expired = await tokens.issueToken({ device_id: device, expires_at: new Date(0) })
checks.push(await verify(rotated.plaintext), await verify(expired.plaintext))
let missing
try {
  await tokens.rotateToken('absent')
} catch (e) {
  missing = e.message
}
const strings = ['', 'a', 'ab_cd_12345', '🪷abcde', 'dvt_foo_12345', 'ABC_1234', 'a\0', 'a\0b']
console.log(
  JSON.stringify({
    checks,
    missing,
    hash: tokens.hashPlaintextToken(plaintext),
    masked: tokens.maskPlaintextToken(plaintext, 'custom_'),
    prefix: rotated.plaintext.slice(0, 4),
    shape: before.map((r) => [
      r.scopes,
      r.last_used_ip,
      !!r.last_used_at,
      !!r.revoked_at,
      r.version,
    ]),
    cases: strings.map((a) => [
      a,
      tokens.hashPlaintextToken(a),
      tokens.maskPlaintextToken(a),
      strings.map((b) => tokens.constantTimeEqual(a, b)),
    ]),
  }),
)
