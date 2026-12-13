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
import {
  getValidProps,
  isUuid,
  isEmail,
  validate,
  safeParse,
} from '@molecule/api-utilities-validation'
import { z } from 'zod'
const strings = [
  '',
  'a@b.c',
  'a+b@host.com',
  'a..b@host.com',
  '"a b"@host.com',
  'abc@[999.1.1.1]',
  'a@host.co\n',
  'a\u00a0b@example.com',
  'a\ufeffb@example.com',
  'user@例子.中国',
  'a@-foo.com',
  '@x.x',
  'x@x',
  'x@@y.com',
]
for (const v of '0123456789abcdef')
  for (const variant of '0123456789ABCDEF')
    strings.push(`01234567-abcd-${v}abc-${variant}000-123456789abc`)
const validators = strings.map((value) => ({
  value,
  uuid: isUuid(value),
  loose: isEmail(value),
  strict: isEmail(value, true),
}))
const schema = z
  .object({ names: z.array(z.string().min(1, 'required')), age: z.number().min(18, 'too young') })
  .transform((x) => x.names[0])
const bad = { names: [''], age: 13 }
const good = { names: ['Ada'], age: 23 }
let message
try {
  getValidProps({ name: 'User', schema, props: bad })
} catch (error) {
  message = error.message
}
const validation = {
  validators,
  message,
  parsed: validate(schema, good),
  safe: safeParse(schema, bad).success,
  props: getValidProps({ name: 'User', schema, props: good }),
}
const dates = [
  '2026',
  '2026-03',
  '2026-03-08',
  '2026-03-08T12:15:00Z',
  '2026-03-08T12:15Z',
  '2026-03-08T12:15:00.001999Z',
  '2026-03-08T12:15:00+0530',
  '2026-03-08T12:15:00-03:30',
  'Sun, 08 Mar 2026 08:30:00 GMT',
  '1968-12-31T23:59:59.999Z',
  'invalid',
  '2024-13-01',
].map((value) => {
  try {
    return { value, ms: rank.toEpochMs(value) }
  } catch (error) {
    return { value, error: error.message }
  }
})
const helpers = [-1, 0, 1, 1e12].map((value) => ({
  value,
  sign: rank.sign(value),
  hours: rank.hoursBetween(value, now.getTime()),
}))
let unknown
try {
  rank.rankScore('unknown', { ups: 0, downs: 1, createdAt: 0 }, { now })
} catch (error) {
  unknown = error.message
}
console.log(
  JSON.stringify({
    reviews,
    ranks,
    slugs,
    table,
    validation,
    dates,
    helpers,
    unknown,
    epoch: rank.toEpochMs(now),
  }),
)
