import { provider as bcrypt } from '@molecule/api-password-bcrypt'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import * as facade from '@molecule/api-password'
import { readFileSync } from 'node:fs'

const { password, digests } = JSON.parse(readFileSync(0, 'utf8'))
const result = {}
for (const [name, provider] of Object.entries({ bcrypt, scrypt })) {
  facade.setProvider(provider)
  const digest = await facade.hash(password, 4)
  const accepted = await facade.compare(password, digests[name])
  const rejected = await facade.compare('wrong', digests[name])
  result[name] = { digest, accepted, rejected }
}
result.legacy = await scrypt.compare(password, digests.bcrypt)
try {
  await bcrypt.hash('é'.repeat(37), 4)
} catch (error) {
  result.limit = [error.message, error.statusCode, error.errorKey]
}
result.invalid = []
for (const value of [null, false, 123, {}]) {
  const messages = []
  for (const fn of [() => bcrypt.hash(value, 4), () => bcrypt.compare(password, value)]) {
    try {
      await fn()
    } catch (error) {
      messages.push(error.message)
    }
  }
  result.invalid.push([value, ...messages])
}
console.log(JSON.stringify(result))
