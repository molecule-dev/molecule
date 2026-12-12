import { readFileSync } from 'node:fs'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
const input = JSON.parse(readFileSync(0, 'utf8'))
process.env.JWT_PRIVATE_KEY = input.rsa
process.env.JWT_PUBLIC_KEY = input.public
const api = await import('@molecule/api-jwt')
api.setProvider(provider)
const output = {}
for (const algorithm of ['HS256', 'RS256']) {
  const key = algorithm === 'RS256' ? input.rsa : input.secret
  const verifyKey = algorithm === 'RS256' ? input.public : input.secret
  const incoming = api.verify(input[algorithm], { algorithms: [algorithm] }, verifyKey)
  const { id, userId, deviceId } = incoming
  const token = api.sign({ id, userId, deviceId }, { algorithm, expiresIn: 600 }, key)
  const expired = api.sign({ id, userId, deviceId }, { algorithm, expiresIn: -1 }, key)
  const future = api.sign({ id, userId, deviceId }, { algorithm, notBefore: 300 }, key)
  output[algorithm] = { incoming, token, expired, future, decoded: api.decode(token) }
}
console.log(JSON.stringify(output))
