import { text as readStdin } from 'node:stream/consumers'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
const { secret, keyUrl, QRImageUrl, username, service } = JSON.parse(await readStdin(process.stdin))
const expected = await provider.getUrls({ secret, username, service })
const decode = (url) => {
  const { data, width, height } = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'))
  return jsQR(new Uint8ClampedArray(data), width, height)?.data
}
if (
  expected.keyUrl !== keyUrl ||
  decode(expected.QRImageUrl) !== keyUrl ||
  decode(QRImageUrl) !== keyUrl
)
  throw Error('QR code or enrollment URI mismatch')
const epoch = Math.floor(Date.now() / 30000) * 30 + 15
Date.now = () => epoch * 1000
const step = Math.floor(epoch / 30)
const otp = (offset) => generateSync({ secret, epoch: epoch + offset * 30 })
const token = otp(0)
const cases = []
for (const data of [
  { token },
  { token: otp(-2) },
  { token: otp(-3) },
  { token: otp(1) },
  { token: otp(2) },
  { token: otp(-1), epochTolerance: [0, 0] },
  { token: token.slice(0, 3) + ' ' + token.slice(3) },
  { token: 123456 },
  { token: 'abc' },
  { token, afterTimeStep: step },
  { token, afterTimeStep: step + 10 },
  { token, afterTimeStep: step - 1 },
  { token: otp(5), afterTimeStep: step + 10 },
  { token, secret: '' },
  { token, secret: 'AA' },
  { token, secret: 'A'.repeat(104) },
  { token, secret: 'invalid!' },
]) {
  try {
    cases.push({ data, result: await provider.verify({ secret, ...data }) })
  } catch (e) {
    cases.push({ data, error: e.message })
  }
}
console.log(JSON.stringify({ epoch, cases, size: provider.generateSecret().length }))
