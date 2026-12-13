import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
const { root, tokens, claims } = JSON.parse(await readStdin(process.stdin))
for (const key of ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY', 'JWT_EXPIRES_TIME', 'JWT_ALGORITHM'])
  delete process.env[key]
process.env.JWT_KEYS_DIR = root
process.env.NODE_ENV = 'development'
const api = await import('@molecule/api-jwt')
api.setProvider((await import('@molecule/api-jwt-jsonwebtoken')).provider)
for (const token of tokens) {
  const result = api.verify(token)
  for (const [key, value] of Object.entries(claims)) assert.equal(result[key], value)
}
console.log(api.sign(claims))
