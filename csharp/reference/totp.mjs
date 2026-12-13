import { text as readStdin } from 'node:stream/consumers'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'
import assert from 'node:assert/strict'
const { params, QRImageUrl } = JSON.parse(await readStdin(process.stdin))
const { keyUrl } = await provider.getUrls(params)
const { width, height, data } = PNG.sync.read(Buffer.from(QRImageUrl.split(',')[1], 'base64'))
assert.equal(jsQR(new Uint8ClampedArray(data), width, height).data, keyUrl)
const cases = []
async function verify(input) {
  try {
    cases.push({ input, result: await provider.verify(input) })
  } catch (error) {
    cases.push({ input, error: error.message })
  }
}
const epoch = 1800000015
Date.now = () => epoch * 1000
for (const secret of [params.secret, provider.generateSecret()]) {
  for (let d = -4; d <= 4; d++) {
    const token = generateSync({ secret, epoch: epoch + d * 30 })
    for (const afterTimeStep of [null, 59999998, 60000000, 60000001, 60000100, -1, 1.5]) {
      for (const epochTolerance of [undefined, [0, 0], [10, 25], [90, 60]])
        await verify({ secret, token, afterTimeStep, epochTolerance })
    }
    await verify({ secret: secret.toLowerCase(), token: token.slice(0, 3) + ' ' + token.slice(3) })
  }
  for (const token of [null, 564271, '', 'abc123', '1234567', '12-3456', '１２３４５６'])
    await verify({ secret, token })
}
for (const secret of ['', 'AA', 'AA!', 'A'.repeat(128), 'A'.repeat(16), 'A'.repeat(8)])
  await verify({ secret, token: '123456' })
console.log(JSON.stringify({ keyUrl, cases }))
