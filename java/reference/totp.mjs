import { readFileSync } from 'node:fs'
import { provider } from '@molecule/api-two-factor-otplib'
import { generateSync } from 'otplib'
import assert from 'node:assert/strict'
const rows = [],
  urls = []
const keys = [readFileSync(0, 'utf8'), provider.generateSecret()]
for (const secret of keys) {
  assert.match(secret, /^[A-Z2-7]{32}$/)
  for (const [username, service] of [
    ['normal@example.com', 'App'],
    ['name:a', 'X:Y'],
    ['é', 'A & B'],
    ['A / B?=@', ''],
    ['special~!', '()'],
  ]) {
    const args = { username, service, secret }
    urls.push([args, await provider.getUrls(args)])
  }
}
async function check(input) {
  try {
    rows.push([input, Date.now(), await provider.verify(input)])
  } catch (e) {
    rows.push([input, Date.now(), { error: e.message }])
  }
}
for (const epoch of [1720000011, 1720000020, 1720000039]) {
  Date.now = () => epoch * 1000
  for (const secret of keys) {
    for (let step = -5; step <= 5; step++) {
      const token = generateSync({ secret, epoch: epoch + step * 30 })
      for (const epochTolerance of [undefined, [0, 0], [1, 1], [29, 7], [120, 90]])
        for (const afterTimeStep of [
          undefined,
          Math.floor(epoch / 30) - 1,
          Math.floor(epoch / 30),
          Math.floor(epoch / 30) + 20,
          -2,
        ])
          await check({ secret, token, afterTimeStep, epochTolerance })
      await check({ secret, token: ' ' + token.slice(0, 3) + '\t' + token.slice(3) + '\n' })
    }
    for (const token of ['', '00000', 'aabbcc', '١٢٣٤٥٦', '123 4 56', '\uFEFF123456', '1234567'])
      await check({ secret, token })
  }
}
for (const secret of [
  '',
  'A',
  'AA',
  'AAAA',
  'AAAAAA',
  'A'.repeat(15),
  'A'.repeat(16),
  'A'.repeat(17),
  'A'.repeat(20) + '====',
  'A'.repeat(104),
  'a'.repeat(32),
  '0'.repeat(32),
  'a b c',
  '*',
])
  await check({ secret, token: '000000' })
console.log(JSON.stringify({ rows, urls }))
