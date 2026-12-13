import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
async function source(file) {
  const text = await readFile(new URL('../../packages/api/' + file, import.meta.url), 'utf8')
  return import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(text)).toString('base64')
  )
}
const { provider } = await source('bonds/rate-limit/memory/src/provider.ts')
const { isUuid } = await source('utilities/validation/src/isUuid.ts')
const identifiers = [
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
  '00000000-0000-0000-0000-000000000000',
  '',
]
for (const v of '0123456789abcdef')
  for (const variant of '0123456789abcdef')
    identifiers.push(`01234567-abcd-${v}abc-${variant}000-123456789abc`)
let now = 1800000000000
Date.now = () => now
const rows = []
for (let i = 0; i < 320; i++) {
  const key = 's' + (i % 11)
  const limits =
    i % 3 === 0
      ? { max: 1 + (i % 9), windowMs: 2000 + i * 10 }
      : i % 7 === 0
        ? { max: 6 }
        : undefined
  const cost = (i % 5) + 1
  const calls = [await provider.consume(key, cost, limits), await provider.check(key)]
  if (i % 4 === 0) await provider.refund(key, 1)
  calls.push(await provider.check(key))
  for (const row of calls) {
    row.resetAt = row.resetAt.getTime()
    row.retryAfter ??= null
  }
  rows.push({ now, key, cost, limits, calls })
  now += 67
}
await provider.configure({ keyPrefix: 'cap', windowMs: 100000, max: 2 })
now += 120000
for (let i = 0; i < 10000; i++)
  if (!(await provider.consume('c' + i, 1, { windowMs: i === 9989 ? 1234 : 90000 })).allowed)
    throw new Error('Capacity exhausted early')
const capacity = [await provider.check('fresh'), await provider.consume('fresh')]
now += 1234
capacity.push(await provider.consume('fresh'))
for (const row of capacity) {
  row.resetAt = row.resetAt.getTime()
  row.retryAfter ??= null
}
process.stdout.write(
  JSON.stringify({ identifiers: identifiers.map((x) => [x, isUuid(x)]), rows, capacity }),
)
