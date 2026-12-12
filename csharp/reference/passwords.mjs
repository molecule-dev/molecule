import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { provider as bcrypt } from '@molecule/api-password-bcrypt'
import { provider as scrypt } from '@molecule/api-password-scrypt'
const { password, bc, sc } = JSON.parse(readFileSync(0, 'utf8'))
for (const [provider, hash] of [
  [bcrypt, bc],
  [scrypt, sc],
  [scrypt, bc],
]) {
  assert.equal(await provider.compare(password, hash), true)
  assert.equal(await provider.compare('wrong', hash), false)
}
const failures = []
for (const [pass, cost] of [
  ['🧊'.repeat(19), 4],
  [password, 3],
  [password, 17],
  [password, 4.2],
]) {
  await assert.rejects(bcrypt.hash(pass, cost), (e) => {
    failures.push(e.message)
    return true
  })
}
console.log(
  JSON.stringify({ bc: await bcrypt.hash(password, 4), sc: await scrypt.hash(password), failures }),
)
