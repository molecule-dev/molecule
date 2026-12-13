import { text as readStdin } from 'node:stream/consumers'
import { readFileSync } from 'node:fs'
import { createEnvProvider } from '@molecule/api-secrets-env'
const { layers, values } = JSON.parse(await readStdin(process.stdin))
const env = createEnvProvider({ layers })
const overriding = createEnvProvider({ layers, override: true })
const result = [await env.get('TEST_PHP_EXAMPLE'), await overriding.get('TEST_PHP_EXAMPLE')]
await overriding.syncToEnv(['TEST_PHP_EXAMPLE'])
result.push(process.env.TEST_PHP_EXAMPLE)
for (const value of values) {
  await env.set('TEST_PHP_EXAMPLE', value)
  result.push(await env.get('TEST_PHP_EXAMPLE'), readFileSync(layers.at(-1), 'utf8'))
}
await env.delete('TEST_PHP_EXAMPLE')
result.push(await env.get('TEST_PHP_EXAMPLE'), readFileSync(layers.at(-1), 'utf8'))
for (const [key, value] of [
  ['8X', 'v'],
  ['BAD-KEY', 'bad'],
  ['KEY', 'a\0b'],
]) {
  try {
    await env.set(key, value)
  } catch (error) {
    result.push(error.message)
  }
}
process.stdout.write(JSON.stringify(result))
