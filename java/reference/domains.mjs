import { strict as assert } from 'node:assert'
import { get, validateBonds } from '@molecule/api-bond'
const result = {}
for (const key of process.argv.slice(2)) {
  const api = await import('@molecule/api-' + key)
  assert.equal(api.hasProvider(), false)
  if (api.getOptionalProvider) assert.equal(api.getOptionalProvider(), null)
  let missing,
    required = false
  try {
    api.getProvider()
  } catch (e) {
    missing = e.message
  }
  assert.ok(missing)
  try {
    validateBonds()
  } catch (e) {
    assert.ok(e.message.includes(key))
    required = true
  }
  const calls = {}
  const methods = Object.keys(api).filter(
    (k) => !['getProvider', 'getOptionalProvider', 'setProvider', 'hasProvider'].includes(k),
  )
  for (const name of methods) {
    const args = Array.from(
      { length: key === 'video-rooms' && name === 'createRoom' ? 1 : api[name].length },
      (_, i) => ({ i }),
    )
    const value = {}
    const provider = new Proxy(
      {},
      {
        get:
          (_, method) =>
          (...input) => {
            assert.equal(calls[name], undefined)
            calls[name] = [method, input.map((arg) => args.indexOf(arg))]
            return value
          },
      },
    )
    api.setProvider(provider)
    assert.equal(api.hasProvider(), true)
    assert.equal(get(key), provider)
    assert.equal(api.getProvider(), provider)
    if (api.getOptionalProvider) assert.equal(api.getOptionalProvider(), provider)
    const output = await api[name](...args)
    assert.equal(
      output,
      [
        'addUrl',
        'registerHelper',
        'registerPartial',
        'start',
        'stop',
        'close',
        'setTenant',
      ].includes(name) ||
        (name === 'schedule' && key === 'scheduler')
        ? undefined
        : value,
    )
    const failure = new Error(name)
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
      async () => api[name](...args),
      (e) => e === failure,
    )
  }
  if (key === 'video-rooms') {
    api.setProvider({ createRoom: (options) => options })
    assert.deepEqual(await api.createRoom(), {})
  }
  const unsupported = {}
  for (const name of {
    image: ['rotate', 'flip', 'flop'],
    pdf: ['getMetadata', 'toImages'],
    geolocation: ['autocomplete', 'getTimezone'],
    cron: ['close'],
  }[key] ?? []) {
    api.setProvider({})
    try {
      assert.equal(await api[name](), undefined)
      unsupported[name] = null
    } catch (e) {
      if (name === 'close') throw e
      unsupported[name] = e.message
    }
  }
  validateBonds()
  result[key] = { required, missing, optional: !!api.getOptionalProvider, calls, unsupported }
}
console.log(JSON.stringify(result))
