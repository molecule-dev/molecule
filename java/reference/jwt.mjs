import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
process.env.JWT_PRIVATE_KEY = input.privateKey
process.env.JWT_PUBLIC_KEY = input.publicKey
process.env.JWT_ALGORITHM = 'RS256'
process.env.JWT_EXPIRES_TIME = '900'
const jwt = await import('@molecule/api-jwt')
const { provider } = await import('@molecule/api-jwt-jsonwebtoken')
jwt.setProvider(provider)
const verified = jwt.verify(input.signed)
const { exp, ...claims } = verified
const token = jwt.sign(claims)
const expired = jwt.sign({ ...claims, iat: claims.iat - 3600 })
const future = jwt.sign({ ...claims, nbf: exp + 1000 })
const rejected = []
for (const value of [expired, future, 'bad-token']) {
  try {
    jwt.verify(value)
    rejected.push(false)
  } catch {
    rejected.push(true)
  }
}
console.log(JSON.stringify({ verified, token, expired, future, rejected }))
