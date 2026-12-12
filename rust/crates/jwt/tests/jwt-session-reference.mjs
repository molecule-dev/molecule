import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [core, implementation] = process.argv.slice(2)
const session = await import(pathToFileURL(core))
const { provider } = await import(pathToFileURL(implementation))
const key = 'rust-jwt-loopback-fixture-key-never-for-production'
const operations = {
  sign: (payload) => provider.sign(payload, { algorithm: 'HS256', expiresIn: 60 }, key),
  verify: (token) => provider.verify(token, { algorithms: ['HS256'] }, key),
  decode: (token) => provider.decode(token),
}
await assert.rejects(session.decode('rust-malformed'))
session.bindLegacyOperations(operations)
const cases = []
for (const asynchronous of [false, true]) {
  if (asynchronous) {
    session.setAsyncProvider({
      async signAsync(payload) {
        return operations.sign(payload)
      },
      async verifyAsync(token) {
        return operations.verify(token)
      },
      decode: operations.decode,
    })
  }
  const payload = {
    sub: 'rust-session',
    userId: 'rust-session-user',
    settings: { notifications: false },
  }
  if (asynchronous) {
    assert.throws(() => session.signSync(payload))
  } else {
    assert.equal((await session.verify(session.signSync(payload))).sub, payload.sub)
  }
  const token = await session.sign(payload)
  const verified = await session.verify(token)
  const decoded = await session.decode(token)
  assert.deepEqual(verified, decoded)
  const { exp, iat, ...claims } = decoded
  assert.equal(exp - iat, 60)
  const invalid = (await session.decode('rust-malformed')) === null
  assert.equal(invalid, true)
  cases.push({ synchronous: !asynchronous, claims, invalid })
}
process.stdout.write(JSON.stringify(cases))
