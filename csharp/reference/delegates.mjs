import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { get, unbond, validateBonds } from '@molecule/api-bond'
const packages = JSON.parse(await text(process.stdin))
const results = {}
for (const [name, methods] of Object.entries(packages)) {
  const api = await import(name)
  const category = name.slice('@molecule/api-'.length)
  assert.deepEqual(
    Object.keys(api).sort(),
    ['getProvider', 'setProvider', 'hasProvider', ...new Set(methods.map((m) => m.name))].sort(),
  )
  assert.equal(api.hasProvider(), false)
  let missing
  try {
    api.getProvider()
  } catch (e) {
    missing = e.message
  }
  assert.ok(missing)
  assert.throws(validateBonds)
  const calls = []
  for (const { name: method, args, result } of methods) {
    let recorded
    const provider = new Proxy(
      {},
      {
        get:
          (_, key) =>
          (...actual) => {
            recorded = [key, actual]
            return result
          },
      },
    )
    api.setProvider(provider)
    assert.equal(get(category), provider)
    assert.equal(api.hasProvider(), true)
    assert.equal(api.getProvider(), provider)
    const value = await api[method](...args)
    calls.push([...recorded, value])
    const failure = new Error(method)
    api.setProvider(
      new Proxy(
        {},
        {
          get: () => () => {
            throw failure
          },
        },
      ),
    )
    await assert.rejects(
      async () => api[method](...args),
      (e) => e === failure,
    )
    unbond(category)
    assert.equal(api.hasProvider(), false)
  }
  results[name] = { missing, calls }
}
console.log(JSON.stringify(results))
