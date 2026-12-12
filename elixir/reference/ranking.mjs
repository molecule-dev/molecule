import { readFile } from 'node:fs/promises'
import { rankScore } from '@molecule/api-rank-score'
import { initialSm2State, reviewSm2 } from '@molecule/api-spaced-repetition'
import { slugify, uniqueSlug } from '@molecule/api-slug'

const cases = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/contract.json', import.meta.url)),
)
const initial = initialSm2State(new Date(cases.review[0].now))
const review = cases.review.map(({ state, grade, now }) =>
  reviewSm2(state, grade, { now: new Date(now) }),
)
const rank = cases.rank.map(({ algorithm, item, context }) => rankScore(algorithm, item, context))
const slug = cases.slug.map(({ text, options }) => slugify(text, options))
const unique = await uniqueSlug('Café', (candidate) => ['cafe', 'cafe-2'].includes(candidate))
console.log(JSON.stringify({ initial, review, rank, slug, unique }))
