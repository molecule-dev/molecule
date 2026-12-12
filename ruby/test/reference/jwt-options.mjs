import { provider } from '@molecule/api-jwt-jsonwebtoken'
import { randomBytes } from 'node:crypto'
const secret = randomBytes(48)
const rows = []
function check(action, claims, options, missing = false) {
  const key = missing ? '' : secret
  let outcome
  try {
    if (action === 'sign') {
      const token = provider.sign(claims, options, key)
      const { header, payload } = provider.decode(token, { complete: true })
      outcome = { header, payload }
    } else {
      const token = provider.sign(claims, {}, secret)
      outcome = provider.verify(token, options, key)
    }
  } catch (e) {
    outcome = { error: e.message }
  }
  rows.push({ action, claims, options, missing, outcome })
}
const sample = { iat: 1700000000 }
for (const expiresIn of [
  '30s',
  '1.5 hours',
  '2 days',
  '100',
  '5000 ms',
  '-.5m',
  '2 WEEKS',
  '1 year',
  '15 mins',
  '2 yrs',
  '1.2 secs',
  0,
  1.2,
  'bad',
  '',
  false,
])
  check('sign', sample, { expiresIn })
for (const notBefore of ['3 hrs', '1d', '-5 seconds', 'bad', 1.25])
  check('sign', sample, { notBefore })
for (const key of ['exp', 'nbf', 'iat']) check('sign', { [key]: 'bad' }, {})
for (const [field, claim] of Object.entries({
  expiresIn: 'exp',
  notBefore: 'nbf',
  issuer: 'iss',
  subject: 'sub',
  audience: 'aud',
  jwtid: 'jti',
}))
  check('sign', { [claim]: 1 }, { [field]: ['exp', 'nbf'].includes(claim) ? 1 : 'x' })
for (const field of ['issuer', 'audience', 'subject', 'keyid', 'jwtid'])
  check('sign', sample, { [field]: 12 })
check('sign', sample, { keyid: 'default', header: { kid: 'header' } })
check('sign', { iat: 0 }, {})
check('sign', sample, { algorithm: false })
check('sign', sample, { audience: ['a', 12] })
check('sign', sample, { header: null })
for (const maxAge of ['invalid', '1 second', null, false, [], 0, '', '500 years'])
  check('verify', sample, { maxAge })
for (const options of [
  { issuer: ['test', 'other'] },
  { audience: ['one', 'two'] },
  { subject: 'invalid' },
  { jwtid: 'missing' },
])
  check('verify', sample, options)
for (const action of ['sign', 'verify']) check(action, sample, {}, true)
console.log(JSON.stringify(rows))
