import assert from 'node:assert/strict'

import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { createApiKey, recordApiKeyUse, verifyApiKey } from '@molecule/api-resource-api-key'

const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'))
const input = JSON.parse((await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''))
const pool = createPool({ connectionString: endpoint, max: 2 })
setPool(pool)
setStore(createStore(pool))

try {
  if (input.phase === 'issue') {
    const rust = await verifyApiKey(input.plaintext)
    assert.ok(rust && rust.user_id === input.owner)
    assert.deepEqual(rust.scopes, ['rust-read'])
    await recordApiKeyUse(rust.id)
    const { apiKey, plaintext } = await createApiKey({
      user_id: input.owner,
      name: 'rust-published-key',
      scopes: ['rust-write', 'rust-read'],
      expires_at: new Date(input.expiresAt),
      prefix: 'rust-sk_',
    })
    assert.ok(apiKey.created_at.getTime() > 0)
    process.stdout.write(JSON.stringify({ id: apiKey.id, plaintext }))
  } else {
    assert.equal(await verifyApiKey(input.revoked), null)
    const rotated = await verifyApiKey(input.plaintext)
    assert.ok(rotated && rotated.user_id === input.owner)
    assert.deepEqual(rotated.scopes, ['rust-write', 'rust-read'])
    process.stdout.write(JSON.stringify({ verified: true }))
  }
} finally {
  await pool.end()
}
