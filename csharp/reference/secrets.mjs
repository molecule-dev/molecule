import { bond } from '@molecule/api-bond'
import * as api from '@molecule/api-secrets'
import { createEnvProvider } from '@molecule/api-secrets-env'
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const dir = await mkdtemp(join(tmpdir(), 'mol-env-'))
try {
  const base = join(dir, 'base'),
    top = join(dir, 'top')
  const keys = ['A', 'B', 'C', 'D', 'E'].map((k) => 'CS_TEST_' + k)
  const [a, b, c, d, e] = keys
  for (const key of keys) delete process.env[key]
  process.env[a] = 'process'
  const output = [
    api.getAllSecretDefinitions(),
    api.hasProvider(),
    api.getProvider(),
    await api.get(a),
    await api.getMany([a]),
  ]
  await writeFile(base, '# layer\nCS_TEST_A=base\nCS_TEST_B=lower\n')
  await writeFile(top, 'CS_TEST_A=top\nCS_TEST_B="line\\nnext"\n')
  const layers = [base, top]
  const env = createEnvProvider({ layers })
  api.setProvider(env)
  assert.equal(env, api.getProvider())
  output.push(
    env.name,
    await env.isAvailable(),
    api.hasProvider(),
    await api.getRequired(a),
    await api.getMany([a, b]),
  )
  await api.resolveAll([a, b])
  output.push(process.env[a], process.env[b])
  const provider = createEnvProvider({ layers, override: true })
  api.setProvider(provider)
  await api.syncToEnv([a, b])
  output.push(process.env[a], await api.get(a))
  const defs = [
    { key: a, description: 'A', pattern: '^t' },
    { key: b, description: 'B', pattern: '^b' },
    { key: c, description: 'C', default: 'ok' },
    { key: d, description: 'D', required: false },
    { key: e, description: 'E', helpUrl: 'https://example.invalid' },
  ]
  api.registerSecrets(defs)
  api.registerSecret({ ...defs[0], description: 'updated' })
  const p = { service: 'test', secrets: defs }
  api.registerProvisioner(p)
  assert.equal(api.getProvisionerForSecret(a), p)
  assert.equal(api.getProvisioner('test'), p)
  output.push(
    api.getAllProvisioners().map((x) => x.service),
    api.getSecretDefinitions([...keys, 'UNDEFINED_TEST']),
    await api.validate(defs),
    await api.isConfigured(defs),
  )
  await assert.rejects(api.getRequired(c), (err) => {
    output.push(err.message)
    return true
  })
  const report = await api.buildConfigReport(keys)
  output.push(report)
  bond('logger', { info: (m) => output.push(m), warn: (m) => output.push(m) })
  assert.equal(api.logConfigReport(report), report)
  const error = api.configNotConfiguredError(e, 'demo')
  output.push([error.message, error.statusCode, error.errorKey])
  for (const [key, value] of [
    ['1invalid', 'x'],
    ['bad-key', 'x'],
    [b, 'a\0b'],
  ])
    await assert.rejects(provider.set(key, value), (err) => {
      output.push(err.message)
      return true
    })
  await Promise.all([provider.set(b, 'space "quote" #\t\\\n'), provider.set(c, 'new')])
  output.push(await provider.getMany([a, b, c]), await readFile(top, 'utf8'))
  if (process.platform !== 'win32') output.push((await stat(top)).mode & 0o777)
  await provider.delete(b)
  output.push(await provider.get(b), await readFile(top, 'utf8'))
  console.log(JSON.stringify(output))
} finally {
  await rm(dir, { recursive: true, force: true })
}
