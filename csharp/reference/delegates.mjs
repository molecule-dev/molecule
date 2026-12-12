import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { get, unbond, unexpectBond, validateBonds } from '@molecule/api-bond'
const packages = JSON.parse(await text(process.stdin))
const results = {}
for (const [name, methods] of Object.entries(packages)) {
  const api = await import(name)
  const category = name.slice('@molecule/api-'.length)
  const optional = ['calendar', 'kyc', 'scheduler'].includes(category)
  assert.deepEqual(
    Object.keys(api).sort(),
    [
      'getProvider',
      'setProvider',
      'hasProvider',
      ...(category === 'encryption'
        ? [
            'ENCRYPTED_STREAM_FORMAT',
            'ENCRYPTION_STREAM_ERROR_NAME',
            'EncryptionStreamError',
            'isEncryptionStreamError',
            'hasStreamEncryption',
          ]
        : []),
      ...(optional ? ['getOptionalProvider'] : []),
      ...new Set(methods.map((m) => m.name)),
    ].sort(),
  )
  assert.equal(api.hasProvider(), false)
  let missing
  try {
    api.getProvider()
  } catch (e) {
    missing = e.message
  }
  assert.ok(missing)
  if (optional) {
    assert.equal(api.getOptionalProvider(), null)
    validateBonds()
  } else assert.throws(validateBonds)
  const calls = []
  for (const { name: method, args, result } of methods) {
    let recorded
    const cron = category === 'cron' && method === 'schedule'
    const tenancy = method === 'getTenantMiddleware'
    const stream = method === 'importCSV'
    if (cron) args[2] = async () => 'ran'
    if (stream) args[1] = Buffer.from(args[1], 'base64')
    const middleware = (_req, _res, next) => next()
    const provider = new Proxy(
      {},
      {
        get:
          (_, key) =>
          (...actual) => {
            if (key === 'registerHelper') actual[1] = actual[1]('one', 'two')
            recorded = [key, actual]
            return tenancy ? middleware : result
          },
      },
    )
    api.setProvider(provider)
    assert.equal(get(category), provider)
    assert.equal(api.hasProvider(), true)
    assert.equal(api.getProvider(), provider)
    if (optional) assert.equal(api.getOptionalProvider(), provider)
    if (method === 'registerHelper') args[1] = (...values) => values.join('-')
    const value = await api[method](...args)
    if (cron) {
      assert.equal(recorded[1][2], args[2])
      recorded[1][2] = await recorded[1][2]()
    }
    if (stream) {
      assert.equal(recorded[1][1], args[1])
      recorded[1][1] = recorded[1][1].toString('base64')
    }
    if (tenancy) assert.equal(value, middleware)
    calls.push([...recorded, tenancy ? value({}, {}, () => true) : value])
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
  unexpectBond(category)
  let guard = null
  if (category === 'external-auth') {
    await assert.rejects(api.verifyUserToken('example'), (e) => {
      guard = e.message
      return true
    })
  }
  results[name] = { missing, calls, guard }
}
console.log(JSON.stringify(results))
