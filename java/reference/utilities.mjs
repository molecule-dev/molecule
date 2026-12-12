import { setStore } from '@molecule/api-database'
import * as rank from '@molecule/api-rank-score'
import { slugify, uniqueSlug, uniqueSlugInTable } from '@molecule/api-slug'
import { initialSm2State, reviewSm2 } from '@molecule/api-spaced-repetition'
const now = new Date('2026-03-08T08:30:00Z')
const reviews = []
for (const grades of [
  [0, 1, 2, 3, 4, 5, 5, 4, 3, 0],
  [5, 5, 5, 5, 5, 2, 4, 4],
  [0, 0, 0, 0, 0, 0, 3, 3, 3],
]) {
  let state = initialSm2State(now)
  const steps = [state]
  for (const grade of grades) {
    state = reviewSm2(state, grade, { now: state.next_review })
    steps.push(state)
  }
  reviews.push({ grades, steps })
}
const ranks = []
for (const [ups, downs] of [
  [0, 0],
  [0, 15],
  [9, 9],
  [51, 3],
  [84, 512],
  [1, 0],
]) {
  for (const createdAt of [now.getTime() + 3600000, 0, now.getTime() - 1500]) {
    for (const gravity of [undefined, 0, 1.3, 3]) {
      const item = { ups, downs, createdAt }
      const ctx = { now, gravity }
      for (const algorithm of [
        'hn',
        'reddit-hot',
        'reddit-best',
        'reddit-controversial',
        'recency',
        'score',
      ]) {
        ranks.push({ algorithm, item, ctx, result: rank.rankScore(algorithm, item, ctx) })
      }
    }
  }
}
const slugs = []
for (const text of [
  'Øresund ß Æ Œ ð ł ı þ đ',
  '  a b 123😆',
  '東京',
  '⑧Ⓐ',
  'Nørth gate and garden',
  'åß café',
  '',
  '---',
  'a_b_c_d_f',
]) {
  for (const separator of ['-', '_', '::', '']) {
    for (const maxLength of [0, 1, 5, 9, 80]) {
      const options = { separator, maxLength }
      const result = slugify(text, options)
      const attempts = []
      const unique = await uniqueSlug(
        text,
        (slug) => {
          attempts.push(slug)
          return attempts.length < 3
        },
        options,
      )
      slugs.push({ text, separator, maxLength, result, attempts, unique })
    }
  }
}
setStore({
  findOne: async (table, where) => {
    if (table !== 'posts' || where[0].field !== 'slug') throw new Error('Bad lookup')
    return where[0].value === 'hello' ? { id: 'one' } : null
  },
})
const table = await Promise.all(
  ['one', 'two'].map((excludeId) => uniqueSlugInTable('posts', 'slug', 'Hello', { excludeId })),
)
console.log(JSON.stringify({ reviews, ranks, slugs, table }))
