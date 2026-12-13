import * as api from '@molecule/api-password'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import { provider as bcrypt } from '@molecule/api-password-bcrypt'
const text = 'example-ü-🔐'
const [encoded, old] = process.argv.slice(2)
const rounds = []
const initial = api.hasProvider()
let missing
try {
  api.getProvider()
} catch (e) {
  missing = e.message
}
api.setProvider({ hash: (_, n) => n, compare: (a, b) => a === b })
for (const value of ['0', '5', '11', '12.5', '22', 'invalid']) {
  process.env.SALT_ROUNDS = value
  rounds.push([value, await api.hash(text)])
}
const explicit = await api.hash(text, 5)
const flags = [initial, api.hasProvider(), await api.compare('a', 'a'), await api.compare('a', 'b')]
api.setProvider(bcrypt)
const rejected = []
for (const fn of [
  () => api.hash(text, 3),
  () => api.hash(text, 17),
  () => api.hash(text, 4.5),
  () => api.hash('ü'.repeat(37)),
  () => api.hash(null),
  () => api.compare(text, null),
]) {
  try {
    await fn()
  } catch (e) {
    rejected.push(e.message)
  }
}
api.setProvider(scrypt)
const matches = [
  await api.compare(text, encoded),
  await api.compare('other', encoded),
  await api.compare(text, old),
  await api.compare(text, 'invalid'),
]
console.log(
  JSON.stringify({
    missing,
    flags,
    rounds,
    explicit,
    rejected,
    matches,
    encoded: await api.hash(text),
  }),
)
