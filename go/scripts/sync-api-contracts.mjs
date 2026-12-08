/** Record deterministic contract fixtures from the published TypeScript sources. */

import { registerHooks } from 'node:module'
import { syncData } from './sync-data.mjs'

const rankSource = new URL('../../packages/api/utilities/rank-score/src/', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(rankSource.href) &&
      specifier.startsWith('./') &&
      specifier.endsWith('.js')
    ) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { rankScore } = await import(new URL('dispatch.ts', rankSource))
const { toEpochMs, hoursBetween, sign } = await import(new URL('utilities.ts', rankSource))
hooks.deregister()
const { initialSm2State, reviewSm2 } =
  await import('../../packages/api/utilities/spaced-repetition/src/sm2.ts')

const algorithms = ['hn', 'reddit-hot', 'reddit-best', 'reddit-controversial', 'recency', 'score']
const voteFixtures = [
  { ups: 0, downs: 0, createdAt: '2026-04-30T12:00:00Z' },
  { ups: 10, downs: 0, createdAt: '2026-04-29T14:30:00+02:30' },
  { ups: 0, downs: 8, createdAt: Date.UTC(2026, 3, 26) },
  { ups: 400, downs: 400, createdAt: '2026-04-29' },
  { ups: 5, downs: 4, createdAt: Date.UTC(2026, 3, 30, 13, 30) + 0.25 },
  { ups: 1e307, downs: 1e307, createdAt: '2000-02-29T23:59:59.123Z' },
]
const clocks = [
  { now: '2026-04-30T12:00:00Z' },
  { now: Date.UTC(2026, 3, 30, 12) + 0.75, gravity: 1.35 },
  { now: '2026-04-30T19:00:00+07:00', gravity: 0 },
]
const rankings = []
for (const item of voteFixtures) {
  for (const context of clocks) {
    rankings.push({
      item,
      context,
      expected: Object.fromEntries(
        algorithms.map((algorithm) => [algorithm, rankScore(algorithm, item, context)]),
      ),
    })
  }
}
const epoch = ['2000-02-29', '2026-04-30T12:00:00.125-05:30', -245.5, 0].map((value) => ({
  value,
  expected: toEpochMs(value),
}))
const signChecks = [-13, -0, 0, 1e-5, 1e308].map((value) => ({ value, expected: sign(value) }))
const hours = [
  [0, 3600000],
  [7800, 2300],
  [123, 123],
].map(([then, now]) => ({
  then,
  now,
  expected: hoursBetween(then, now),
}))
await syncData(
  new URL('../utilities/rankscore/testdata/contract.json', import.meta.url),
  JSON.stringify({ rankings, epoch, signChecks, hours }, null, 2) + '\n',
)

const reviewTimes = [
  '2026-03-07T23:30:00.123-05:00',
  '2026-03-08T05:00:00.125-04:00',
  '2026-03-09T12:30:00.000-04:00',
  '2026-03-15T23:00:00.750+05:45',
  '2026-03-20T22:47:00.000Z',
  '2026-03-30T00:00:00.000Z',
]
const cards = [
  [5, 4, 3, 5, 5, 4],
  [5, 1, 5, 2, 5, 0],
  [0, 1, 2, 3, 4, 5],
].map((grades) => {
  const initialAt = reviewTimes[0]
  const initial = initialSm2State(new Date(initialAt))
  let prior = initial
  const steps = grades.map((grade, index) => {
    const now = reviewTimes[index]
    prior = reviewSm2(prior, grade, { now: new Date(now) })
    return { grade, now, expected: prior }
  })
  return { initialAt, initial, steps }
})

await syncData(
  new URL('../utilities/spacedrepetition/testdata/contract.json', import.meta.url),
  JSON.stringify(cards, null, 2) + '\n',
)

const { slugify } = await import('../../packages/api/utilities/slug/src/slugify.ts')
const slugs = [
  { text: 'Café au lait' },
  { text: 'Straße Øresund et Dvořák' },
  { text: 'ẞÆœłðþøı' },
  { text: 'Ｃｏｄｅ ⑦ and 𝒢𝑜' },
  { text: '👍️ 日本語 123 !' },
  { text: '  a / b___ c . ' },
  { text: 'abcd xxxyy z', options: { maxLength: 9 } },
  { text: 'abcd xxxyy z', options: { maxLength: 8 } },
  { text: 'one two three four', options: { maxLength: 10, separator: '_' } },
  { text: 'abc def', options: { maxLength: 7, separator: '🧪' } },
  { text: 'abc def', options: { maxLength: 6, separator: '🧪' } },
  { text: 'alpha beta', options: { maxLength: 7, separator: 'é' } },
  { text: 'only', options: { maxLength: 1 } },
].map(({ text, options }) => ({ text, options, expected: slugify(text, options) }))
await syncData(
  new URL('../utilities/slug/testdata/contract.json', import.meta.url),
  JSON.stringify(slugs, null, 2) + '\n',
)
