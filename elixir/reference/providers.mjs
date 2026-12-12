import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import * as bond from '@molecule/api-bond'
const contracts = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/provider-contracts.json', import.meta.url)),
)
const results = {}
for (const [type, { methods }] of Object.entries(contracts)) {
  const api = await import('@molecule/api-' + type)
  assert.deepEqual(
    Object.keys(api).sort(),
    ['setProvider', 'getProvider', 'hasProvider', ...methods.map((m) => m.name)].sort(),
    type,
  )
  assert.equal(api.hasProvider(), false)
  let missing
  try {
    api.getProvider()
  } catch (e) {
    missing = e.message
  }
  assert(missing)
  const rows = []
  for (const id of ['one', 'two']) {
    const provider = Object.fromEntries(
      methods.map(({ operation }) => [operation, (...args) => ({ id, operation, args })]),
    )
    api.setProvider(provider)
    assert(api.hasProvider() && api.getProvider() === provider && bond.get(type) === provider)
    for (const { name, params, required } of methods) {
      for (let n = required; n <= params.length; n++) {
        const args = params.slice(0, n).map((field, index) => ({ field, index }))
        rows.push({ id, name, args, result: await api[name](...args) })
      }
    }
  }
  const failure = new Error('upstream failure')
  api.setProvider(
    Object.fromEntries(
      methods.map((m) => [
        m.operation,
        () => {
          throw failure
        },
      ]),
    ),
  )
  for (const { name } of methods)
    await assert.rejects(
      async () => api[name](),
      (err) => err === failure,
    )
  bond.unbond(type)
  assert.equal(api.hasProvider(), false)
  results[type] = { missing, rows }
}
console.log(JSON.stringify(results))
