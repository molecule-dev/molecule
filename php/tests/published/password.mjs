import { text as readStdin } from 'node:stream/consumers'
import * as core from '@molecule/api-password'
import { provider } from '@molecule/api-password-bcrypt'

const { password, hash } = JSON.parse(await readStdin(process.stdin))
const states = [core.hasProvider()]
try {
  core.getProvider()
} catch (error) {
  states.push(error.message)
}
core.setProvider(provider)
states.push(core.hasProvider(), core.getProvider() === provider)
const errors = []
for (const [input, cost] of [
  ['é'.repeat(37), 4],
  [password, 3],
  [password, 17],
]) {
  try {
    await core.hash(input, cost)
  } catch (error) {
    errors.push(error.message)
  }
}
const verified = [await core.compare(password, hash), await core.compare(password + '!', hash)]
const generated = await core.hash(password, 4)
core.setProvider({ hash: (_, cost) => String(cost) })
const costs = []
for (const value of ['3', '12', '18', '0', 'invalid']) {
  process.env.SALT_ROUNDS = value
  costs.push(await core.hash(password))
}
process.stdout.write(JSON.stringify({ states, errors, verified, generated, costs }))
