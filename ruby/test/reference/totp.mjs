import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync, createGuardrails } from 'otplib'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
import { readFileSync } from 'node:fs'
const decode = (uri) => {
  const { data, width, height } = PNG.sync.read(Buffer.from(uri.split(',')[1], 'base64'))
  return jsQR(new Uint8ClampedArray(data), width, height).data
}
const epoch = 1787845249
Date.now = () => epoch * 1000
const secret = provider.generateSecret()
const params = { service: 'Molecule & Test', username: 'alice+test@example.test', secret }
const { keyUrl, QRImageUrl } = await provider.getUrls(params)
const inputs = []
const step = Math.floor(epoch / 30)
for (const shift of [-3, -2, -1, 0, 1, 2]) {
  const token = generateSync({ secret, epoch: epoch + shift * 30 })
  for (const afterTimeStep of [null, -1, step - 1, step, step + 5]) {
    inputs.push(
      { secret, token, afterTimeStep },
      { secret, token, afterTimeStep, epochTolerance: [30, 0] },
    )
  }
}
const token = generateSync({ secret, epoch })
for (const value of [
  false,
  null,
  1,
  '123',
  '1234567',
  '12AB34',
  token.slice(0, 3) + ' ' + token.slice(3) + ' ',
])
  inputs.push({ secret, token: value })
for (const value of ['', 'AA', 'A'.repeat(140), '123!', secret.slice(0, 16)])
  inputs.push({ secret: value, token })
for (const epochTolerance of [
  [-1, 0],
  [1.5, 0],
  [10000000, 0],
  [1500, 1500],
])
  inputs.push({ secret, token, epochTolerance })
const legacy = secret.slice(0, 16)
inputs.push({
  secret: legacy,
  token: generateSync({
    secret: legacy,
    epoch,
    guardrails: createGuardrails({ MIN_SECRET_BYTES: 10 }),
  }),
})
const trace = []
for (const input of inputs) {
  try {
    trace.push([input, await provider.verify(input)])
  } catch (e) {
    trace.push([input, e.message])
  }
}
const ruby = JSON.parse(readFileSync(0, 'utf8'))
console.log(
  JSON.stringify({
    params,
    epoch,
    keyUrl,
    decoded: decode(QRImageUrl),
    ruby: decode(ruby.QRImageUrl),
    trace,
  }),
)
