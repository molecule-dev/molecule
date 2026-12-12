import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [, , module] = process.argv
const source = pathToFileURL(module)
const require = createRequire(source)
const { createGuardrails, generateSync } = await import(
  pathToFileURL(require.resolve('otplib')).href
)
const { provider } = await import(source.href)
const { epoch, secret, short, token, wrong } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
Date.now = () => epoch * 1000
const guardrails = createGuardrails({ MIN_SECRET_BYTES: 10 })
assert.ok(generateSync({ secret, epoch, guardrails }) === token)
const params = { secret, epochTolerance: [0, 0] }
let truncatedRejected = false
try {
  await provider.verify({ ...params, secret: short, token })
} catch (error) {
  truncatedRejected = error instanceof Error && error.message.includes('minimum 10 bytes')
}
process.stdout.write(
  JSON.stringify({
    newSecretLength: provider.generateSecret().replace(/=+$/, '').length,
    accepted: await provider.verify({ ...params, token }),
    wrong: await provider.verify({ ...params, token: wrong }),
    replay: await provider.verify({ ...params, token, afterTimeStep: Math.floor(epoch / 30) }),
    format: await provider.verify({ ...params, token: '12345' }),
    truncatedRejected,
  }),
)
