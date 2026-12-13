import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { provider as bcrypt } from '@molecule/api-password-bcrypt'
import { provider as scrypt } from '@molecule/api-password-scrypt'

const { password, bc, sc } = JSON.parse(await readStdin(process.stdin))
for (const [provider, hash] of [
  [bcrypt, bc],
  [scrypt, sc],
  [scrypt, bc],
]) {
  assert.equal(await provider.compare(password, hash), true)
  assert.equal(await provider.compare('wrong', hash), false)
}

const failures = []
let lengthMeta = null
for (const [pass, cost] of [
  ['🧊'.repeat(19), 4],
  [password, 3],
  [password, 17],
  [password, 4.2],
]) {
  await assert.rejects(bcrypt.hash(pass, cost), (e) => {
    failures.push(e.message)
    if (lengthMeta === null) lengthMeta = { statusCode: e.statusCode, errorKey: e.errorKey }
    return true
  })
}

// Null argument parity
let nullHashError = null
try {
  await bcrypt.hash(null, 4)
} catch (e) {
  nullHashError = e.message
}
let nullStoredHashError = null
try {
  await bcrypt.compare(password, null)
} catch (e) {
  nullStoredHashError = e.message
}
const nullPasswordCompare = await bcrypt.compare(null, bc)

// Empty password, $2a$/$2y$ variants, and legacy >72-byte compare
const emptyHash = await bcrypt.hash('', 4)
const emptyMatch = await bcrypt.compare('', emptyHash)
const emptyMismatch = await bcrypt.compare('x', emptyHash)
const hash2a = '$2a$' + bc.slice(4)
const hash2y = '$2y$' + bc.slice(4)
const variantMatches = {
  a: await bcrypt.compare(password, hash2a),
  y: await bcrypt.compare(password, hash2y),
}
const legacyLongPassword = 'a'.repeat(80)
const legacyLongHash = await bcrypt.hash('a'.repeat(72), 4)
const legacyLongCompare = await bcrypt.compare(legacyLongPassword, legacyLongHash)

// SALT_ROUNDS env clamping (only inspect cost prefix — keep cost <= 11 so test stays fast)
const envCostResults = {}
const prevSalt = process.env.SALT_ROUNDS
try {
  for (const [label, raw] of [
    ['unset', undefined],
    ['zero', '0'],
    ['fractional', '10.5'],
    ['low', '4'],
    ['valid', '10'],
  ]) {
    if (raw === undefined) delete process.env.SALT_ROUNDS
    else process.env.SALT_ROUNDS = raw
    // Keep fast: test 10 and 12 (2^10 ~ 15ms, 2^12 ~ 60ms)
    const hashed = await bcrypt.hash('clamp-check')
    envCostResults[label] = Number(hashed.slice(4, 6))
  }
} finally {
  if (prevSalt === undefined) delete process.env.SALT_ROUNDS
  else process.env.SALT_ROUNDS = prevSalt
}

console.log(
  JSON.stringify({
    bc: await bcrypt.hash(password, 4),
    sc: await scrypt.hash(password),
    failures,
    lengthMeta,
    nullHashError,
    nullStoredHashError,
    nullPasswordCompare,
    emptyHash,
    emptyMatch,
    emptyMismatch,
    variantMatches,
    legacyLongHash,
    legacyLongCompare,
    envCostResults,
  }),
)
