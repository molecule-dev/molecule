import { provider } from '@molecule/api-password-bcrypt'

const password = 'contract-ü-🔐'
const [encoded] = process.argv.slice(2)
console.log(
  JSON.stringify({
    matches: await provider.compare(password, encoded),
    mismatch: await provider.compare(password + 'x', encoded),
    encoded: await provider.hash(password, 10),
  }),
)
