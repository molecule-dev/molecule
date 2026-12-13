import { createEnvProvider } from '@molecule/api-secrets-env'
import { stat } from 'node:fs/promises'
const layers = process.argv.slice(2)
const env = createEnvProvider({ layers, override: true })
const keys = ['MOLECULE_ENV_A', 'MOLECULE_ENV_B']
const before = await env.getMany(keys)
await env.syncToEnv(keys)
const synced = keys.map((k) => process.env[k])
const value = 'example # \\ " \n\t \r'
await env.set(keys[0], value)
const after = await env.getMany(keys)
await env.delete(keys[0])
const removed = await env.getMany(keys)
const errors = []
for (const [k, v] of [
  ['1invalid', 'x'],
  ['bad-key', 'x'],
  ['VALID', '\0'],
]) {
  try {
    await env.set(k, v)
  } catch (e) {
    errors.push(e.message)
  }
}
console.log(
  JSON.stringify({
    before,
    synced,
    value,
    after,
    removed,
    errors,
    available: await env.isAvailable(),
    mode: (await stat(layers.at(-1))).mode & 0o777,
  }),
)
