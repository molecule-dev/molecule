import { provider as bcrypt } from '@molecule/api-password-bcrypt'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import * as passwords from '@molecule/api-password'
import { readFileSync } from 'node:fs'

async function failure(fn) {
  try {
    await fn()
  } catch (error) {
    return error.message
  }
  throw new Error('Expected failure')
}
const input = JSON.parse(readFileSync(0, 'utf8'))
const { text } = input
const hashes = {}
for (const [name, provider] of Object.entries({ bcrypt, scrypt })) {
  const hash = await provider.hash(text, 4)
  const results = []
  for (const encoded of [input[name], hash, 'bad', input.bcrypt]) {
    results.push(await provider.compare(text, encoded), await provider.compare(text + '!', encoded))
  }
  hashes[name] = { hash, results }
}
const failures = await Promise.all([
  failure(() => bcrypt.hash('é'.repeat(37), 4)),
  failure(() => bcrypt.hash(text, 3)),
  failure(() => bcrypt.hash(text, 17)),
  failure(() => bcrypt.compare(text, null)),
])
const missing = await failure(() => passwords.getProvider())
const absent = passwords.hasProvider()
passwords.setProvider({
  hash: async (value, cost) => [value, cost],
  compare: async (value, hash) => value === hash,
})
const rounds = []
for (const setting of ['', '9', '14', '17', '0', 'invalid']) {
  process.env.SALT_ROUNDS = setting
  rounds.push(await passwords.hash(text))
}
rounds.push(await passwords.hash(text, 6))
console.log(
  JSON.stringify({
    hashes,
    failures,
    missing,
    absent,
    rounds,
    present: passwords.hasProvider(),
    same: await passwords.compare(text, text),
    different: await passwords.compare(text, 'different'),
  }),
)
