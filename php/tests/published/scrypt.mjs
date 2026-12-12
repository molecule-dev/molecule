import { provider } from '@molecule/api-password-scrypt'
import { text } from 'node:stream/consumers'
const { password, native, legacy } = JSON.parse(await text(process.stdin))
const hash = await provider.hash(password)
const cases = [
  native,
  legacy,
  legacy.replace('$2y$', '$2b$'),
  legacy.replace('$2y$', '$2a$'),
  native + '\n',
  native.replace('32768', '16384'),
  native.toUpperCase(),
  native.slice(0, -1),
  legacy.replace('$04$', '$17$'),
  'invalid',
]
const comparisons = []
for (const encoded of cases) comparisons.push([encoded, await provider.compare(password, encoded)])
console.log(JSON.stringify({ hash, comparisons, wrong: await provider.compare('wrong', native) }))
