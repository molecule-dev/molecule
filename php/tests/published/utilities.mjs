import { readFile } from 'node:fs/promises'

import * as breach from '@molecule/api-breach-check'
import { setStore } from '@molecule/api-database'
import * as ranks from '@molecule/api-rank-score'
import { slugify, uniqueSlug, uniqueSlugInTable } from '@molecule/api-slug'
import { initialSm2State, reviewSm2 } from '@molecule/api-spaced-repetition'

import * as validation from '@molecule/api-utilities-validation'

const fixture = JSON.parse(
  await readFile(new URL('../../data/utility-contracts.json', import.meta.url), 'utf8'),
)
const now = new Date('2026-03-08T07:30:00.231Z')
const initial = initialSm2State(now)
const rank = fixture.rank.map(({ algorithm, item, context }) => ({
  algorithm,
  item,
  context,
  expected: ranks.rankScore(algorithm, item, context),
}))
const review = fixture.review.map(({ state, grade, now }) => ({
  state,
  grade,
  now,
  expected: reviewSm2({ ...state, next_review: new Date(state.next_review) }, grade, {
    now: new Date(now),
  }),
}))
const errors = [
  () => ranks.toEpochMs('not-a-time'),
  () => ranks.rankScore('unknown', rank[0].item, rank[0].context),
].map((run) => {
  try {
    run()
  } catch (error) {
    return error.message
  }
  throw new Error('Expected ranking input rejection')
})

const slugs = fixture.slug.map(({ text, options }) => ({
  text,
  options,
  expected: slugify(text, options),
}))
const taken = new Set(['test', 'test-2'])
const unique = await uniqueSlug('Test', (candidate) => taken.has(candidate))
setStore({
  findOne: async (table, [condition]) =>
    table === 'articles' && condition.field === 'slug' && taken.has(condition.value)
      ? { id: 'existing' }
      : null,
})
const table = await Promise.all(
  [{}, { excludeId: 'existing' }].map((options) =>
    uniqueSlugInTable('articles', 'slug', 'Test', options),
  ),
)
let exhausted
try {
  await uniqueSlug('Test', () => true)
} catch (error) {
  exhausted = error.message
}
const email = fixture.validation.email.map(({ input, strict }) => ({
  input,
  strict,
  expected: validation.isEmail(input, strict),
}))
const uuid = fixture.validation.uuid.map(({ input }) => ({
  input,
  expected: validation.isUuid(input),
}))
const schema = {
  parse(value) {
    return value.trim()
  },
  safeParse(value) {
    return typeof value === 'string'
      ? { success: true, data: this.parse(value) }
      : {
          success: false,
          error: {
            issues: [
              { path: ['items', 2, 'title'], message: 'Required' },
              { path: ['email'], message: 'Invalid' },
            ],
          },
        }
  },
}
let rejected
try {
  validation.getValidProps({ name: 'User', schema, props: null })
} catch (error) {
  rejected = error.message
}
const parsed = [
  validation.getValidProps({ name: 'User', schema, props: ' valid ' }),
  validation.validate(schema, ' valid '),
  validation.safeParse(schema, null),
]
const checks = []
for (const { input, cases } of fixture.breach) {
  const split = breach.sha1Split(input)
  const requests = []
  const entries = new Map()
  const writes = []
  const options = {
    cache: {
      get: (key) => entries.get(key),
      set(key, body, ttl) {
        entries.set(key, body)
        writes.push([key, ttl])
      },
    },
    fetch: async (url, { headers }) => {
      requests.push([url, headers])
      return new Response(cases[0].body)
    },
  }
  const results = [
    await breach.checkPassword(input, options),
    await breach.checkPassword(input, options),
    await breach.checkPassword(input, { ...options, padding: false, cacheTtlMs: 1000 }),
  ]
  checks.push({
    input,
    split,
    requests,
    writes,
    results,
    cases: cases.map(({ body }) => ({
      body,
      count: breach.findCountForSuffix(body, split.suffix),
    })),
  })
}
process.stdout.write(
  JSON.stringify({
    checks,
    rank,
    review,
    initial,
    now,
    errors,
    slugs,
    unique,
    table,
    exhausted,
    email,
    uuid,
    parsed,
    rejected,
  }),
)
