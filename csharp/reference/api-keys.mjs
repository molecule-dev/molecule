import { text as readStdin } from 'node:stream/consumers'
import * as keys from '@molecule/api-resource-api-key'
import { setStore } from '@molecule/api-database'
const { plaintext, user } = JSON.parse(await readStdin(process.stdin))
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
})
const issued = await keys.createApiKey({
  user_id: user,
  name: 'example',
  scopes: ['read', 'write'],
  prefix: 'custom_',
})
const verify = async (s) => !!(await keys.verifyApiKey(s))
const checks = [await verify(issued.plaintext), await verify(issued.plaintext + '!')]
await keys.recordApiKeyUse(issued.apiKey.id)
const used = await keys.verifyApiKey(issued.plaintext)
const rotated = await keys.rotateApiKey(issued.apiKey.id)
checks.push(await verify(issued.plaintext), await verify(rotated.plaintext))
await keys.revokeApiKey(rotated.apiKey.id)
const expired = await keys.createApiKey({ user_id: user, name: 'past', expires_at: new Date(0) })
checks.push(await verify(rotated.plaintext), await verify(expired.plaintext))
let missing
try {
  await keys.rotateApiKey('absent')
} catch (e) {
  missing = e.message
}
const strings = ['', 'a', 'ab_cd_12345', '🪷abcde', 'sk_foo_12345', 'ABC_1234', 'a\0', 'a\0b']
console.log(
  JSON.stringify({
    checks,
    missing,
    hash: keys.hashPlaintextToken(plaintext),
    masked: keys.maskPlaintextToken(plaintext, 'custom_'),
    prefix: rotated.plaintext.slice(0, 3),
    shape: [
      rotated.apiKey.name,
      rotated.apiKey.scopes,
      rotated.apiKey.user_id,
      !!used.last_used_at,
      rotated.apiKey.version,
    ],
    cases: strings.map((a) => [
      a,
      keys.hashPlaintextToken(a),
      keys.maskPlaintextToken(a),
      strings.map((b) => keys.constantTimeEqual(a, b)),
    ]),
  }),
)
