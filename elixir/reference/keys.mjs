import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
const [dir, mode] = process.argv.slice(2)
process.env.NODE_ENV = mode
process.env.JWT_KEYS_DIR = dir
delete process.env.JWT_PRIVATE_KEY
delete process.env.JWT_PUBLIC_KEY
process.env.JWT_ALGORITHM = 'RS256'
process.env.JWT_EXPIRES_TIME = '120'
process.env.JWT_REFRESH_TIME = '80'
const { bond } = await import('@molecule/api-bond')
bond('logger', { info() {}, debug() {}, warn() {}, error() {} })
try {
  const api = await import('@molecule/api-jwt')
  api.setProvider(provider)
  const token = api.sign({ value: 42 })
  const payload = api.verify(token)
  const keyFile = join(dir, mode, 'jwt_private_key.pem')
  console.log(
    JSON.stringify({
      token,
      payload,
      mode: statSync(keyFile).mode & 0o777,
      format: readFileSync(keyFile, 'utf8').split('\n')[0],
      refresh: api.JWT_REFRESH_TIME,
      ttl: api.JWT_EXPIRES_TIME,
    }),
  )
} catch (e) {
  if (mode !== 'production') throw e
  console.log(JSON.stringify({ error: e.message }))
}
