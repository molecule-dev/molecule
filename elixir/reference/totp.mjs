import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'
import assert from 'node:assert/strict'
const decode = (uri) => {
  const { data, width, height } = PNG.sync.read(Buffer.from(uri.split(',')[1], 'base64'))
  return jsQR(new Uint8ClampedArray(data), width, height).data
}
if (process.argv[2] === 'decode') {
  console.log(decode(process.argv[3]))
} else {
  const secret = provider.generateSecret()
  const fields = { service: 'Acme Test & Co', username: 'a+b@x.com', secret }
  const { keyUrl, QRImageUrl } = await provider.getUrls(fields)
  assert.equal(decode(QRImageUrl), keyUrl)
  const rows = []
  for (const epoch of [1800000001, 1800000029]) {
    Date.now = () => epoch * 1000
    async function capture(input) {
      try {
        rows.push([epoch, input, await provider.verify(input)])
      } catch (e) {
        rows.push([epoch, input, { error: e.message }])
      }
    }
    for (const i of [-3, -2, -1, 0, 1, 2]) {
      const token = generateSync({ secret, epoch: epoch + i * 30 })
      for (const epochTolerance of [undefined, [0, 0], [2, 2], [60, 30], [90, 60]]) {
        for (const afterTimeStep of [undefined, 59999999, 60000000, 60000005, -1, 0.5]) {
          await capture({
            secret,
            token: token.slice(0, 3) + ' \t' + token.slice(3),
            epochTolerance,
            afterTimeStep,
          })
        }
      }
    }
    for (const token of [null, '', '123', '1234567', '12a456', 123456])
      await capture({ secret, token })
    for (const secret of ['', 'AA', 'AA!', 'A'.repeat(16), 'A'.repeat(104)])
      await capture({ secret, token: '000000' })
    for (const epochTolerance of [
      [-1, 2],
      [3000, 0],
    ])
      await capture({ secret, token: '000000', epochTolerance })
  }
  console.log(JSON.stringify({ fields, keyUrl, rows }))
}
