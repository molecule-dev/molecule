import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import * as bond from '@molecule/api-bond'
const contracts = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/provider-contracts.json', import.meta.url)),
)
const results = {}
for (const [type, { methods, optional }] of Object.entries(contracts)) {
  const api = await import('@molecule/api-' + type)
  assert.deepEqual(
    Object.keys(api).sort(),
    [
      ...(optional ? ['getOptionalProvider'] : []),
      ...(type === 'content' ? ['isContentValidationError'] : []),
      ...(type === 'encryption'
        ? [
            'ENCRYPTED_STREAM_FORMAT',
            'ENCRYPTION_STREAM_ERROR_NAME',
            'EncryptionStreamError',
            'isEncryptionStreamError',
            'hasStreamEncryption',
          ]
        : []),
      ...(type === 'cron' ? ['close'] : []),
      'setProvider',
      'getProvider',
      'hasProvider',
      ...methods.map((m) => m.name),
    ].sort(),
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
  if (optional) assert.equal(api.getOptionalProvider(), null)
  const unsupported = {}
  api.setProvider({})
  for (const m of methods.filter((m) => m.unsupported)) {
    await assert.rejects(
      async () => api[m.name](),
      (err) => {
        unsupported[m.name] = err.message
        return err.message === m.unsupported
      },
    )
  }
  const extra = {}
  if (type === 'encryption') {
    extra.format = api.ENCRYPTED_STREAM_FORMAT
    extra.name = api.ENCRYPTION_STREAM_ERROR_NAME
    extra.codes = [
      'bad-header',
      'unknown-key-version',
      'unknown-key',
      'auth',
      'truncated',
      'overflow',
      'internal',
      'unrecognized',
      42,
    ].map((code) => {
      const e = new api.EncryptionStreamError(code, 'fixture', { cause: new Error('cause') })
      assert.equal(e.cause.message, 'cause')
      assert.equal(e.name, extra.name)
      assert.equal(e.message, 'fixture')
      return [
        e.code,
        api.isEncryptionStreamError(e),
        api.isEncryptionStreamError({ name: e.name, code }),
      ]
    })
    extra.streams = [{}, { encryptStream() {} }, { encryptStream() {}, decryptStream() {} }].map(
      api.hasStreamEncryption,
    )
  }
  if (type === 'cron') {
    await api.close()
    let count = 0
    api.setProvider({
      close() {
        count++
      },
    })
    await api.close()
    extra.count = count
    api.setProvider({
      close() {
        throw Error('close failed')
      },
    })
    await assert.rejects(api.close(), /close failed/)
  }
  if (type === 'content') {
    extra.values = [
      null,
      {},
      'error',
      { code: 'CONTENT_VALIDATION' },
      { code: 'invalid', path: 'x' },
      { code: 'CONTENT_VALIDATION', path: 1 },
      { code: 'CONTENT_VALIDATION', path: '' },
    ].map((e) => [e, api.isContentValidationError(e)])
  }
  const rows = []
  let observed
  for (const id of ['one', 'two']) {
    const provider = Object.fromEntries(
      methods.map(({ operation }) => [
        operation,
        (...args) => (observed = { id, operation, args }),
      ]),
    )
    api.setProvider(provider)
    if (optional) assert.equal(api.getOptionalProvider(), provider)
    assert(api.hasProvider() && api.getProvider() === provider && bond.get(type) === provider)
    for (const { name, params, required } of methods) {
      for (let n = required; n <= params.length; n++) {
        const args = params.slice(0, n).map((field, index) => ({ field, index }))
        observed = null
        const result = await api[name](...args)
        assert(observed)
        rows.push({ id, name, args, result: result ?? null, observed })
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
  results[type] = { missing, rows, unsupported, extra }
}
console.log(JSON.stringify(results))
