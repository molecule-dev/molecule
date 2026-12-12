import { rankScore } from '@molecule/api-rank-score'
import { initialSm2State, reviewSm2 } from '@molecule/api-spaced-repetition'
import { slugify, uniqueSlug } from '@molecule/api-slug'

const now = new Date('2025-12-30T00:00:00.123Z')
const ranks = []
for (const algorithm of [
  'hn',
  'reddit-hot',
  'reddit-best',
  'reddit-controversial',
  'recency',
  'score',
]) {
  for (const [ups, downs] of [
    [0, 0],
    [1, 1],
    [0, 9],
    [1000, 3],
    [8, 22],
  ]) {
    for (const createdAt of [now.getTime() + 1, 0, '2025-12-29T21:59:33Z']) {
      const item = { ups, downs, createdAt }
      for (const context of [{ now }, { now, gravity: 0.3 }])
        ranks.push([algorithm, item, context, rankScore(algorithm, item, context)])
    }
  }
}
const initial = initialSm2State(now)
let state = initial
const reviews = [5, 4, 3, 5, 0, 1, 2, 0, 0, 3, 3, 4, 5, 5].map((grade) => {
  state = reviewSm2(state, grade, { now })
  return [grade, state]
})
const slugs = []
for (const input of [
  'Ärger Ø Łódź ß æ œ ð đ ı þ',
  '  abc 123 def ---',
  '🌍',
  '① foo_bar.',
  'longwordthatisuncut',
]) {
  for (const options of [{}, { separator: '_', maxLength: 7 }, { separator: '-', maxLength: 12 }]) {
    const base = slugify(input, options)
    const unique = await uniqueSlug(input, (slug) => slug === base || slug.endsWith('2'), options)
    slugs.push([input, options, base, unique])
  }
}
console.log(JSON.stringify({ initial, reviews, ranks, slugs }))
