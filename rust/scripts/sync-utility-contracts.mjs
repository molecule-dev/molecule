/** Generate deterministic Rust contract cases using the current TypeScript utilities. */
import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

const upstream = new URL('../../packages/api/utilities/', import.meta.url)
const output = new URL(
  '../crates/utilities/data/contract.json',
  import.meta.url,
)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(upstream.href) &&
      specifier.startsWith('./') &&
      specifier.endsWith('.js')
    ) {
      return next(specifier.replace(/\.js$/, '.ts'), context)
    }
    return next(specifier, context)
  },
})

const [
  { slugify },
  { rankScore },
  { initialSm2State, reviewSm2 },
  { gradeAnswer },
] = await Promise.all(
  [
    'slug/src/slugify.ts',
    'rank-score/src/dispatch.ts',
    'spaced-repetition/src/sm2.ts',
    'quiz-grading/src/engine.ts',
  ].map((path) => import(new URL(path, upstream))),
)
hooks.deregister()

const slug = [
  ['Café au lait: a how-to!', {}],
  ['  Straße über Øresund  ', {}],
  ['Hello   World', {}],
  ['!!!', {}],
  ['word '.repeat(40), { maxLength: 22 }],
  ['A B C', { separator: '_' }],
  ['Æsir þorn Œuvre Đoro łódź ı', {}],
  ['Ｆｕｌｌｗｉｄｔｈ １２３', {}],
  ['First second third', { separator: '💡', maxLength: 15 }],
  ['Title with a longword', { maxLength: 3 }],
].map(([text, options]) => ({
  text,
  options,
  expected: slugify(text, options),
}))

const now = '2026-03-08T07:30:00Z'
const examples = [
  { ups: 20, downs: 2, createdAt: '2026-03-08T05:30:00Z' },
  { ups: 0, downs: 7, createdAt: Date.parse('2026-03-07T05:30:00Z') },
  { ups: 6, downs: 6, createdAt: '2026-03-08T08:30:00Z' },
  { ups: 0, downs: 0, createdAt: '2026-03-03' },
  { ups: 500, downs: 20, createdAt: '2026-03-08T07:00:00+02:00' },
]
const rank = [
  'hn',
  'reddit-hot',
  'reddit-best',
  'reddit-controversial',
  'recency',
  'score',
].flatMap((algorithm) =>
  examples.flatMap((item) =>
    [{ now }, { now: Date.parse(now), gravity: 3.2 }].map((context) => ({
      algorithm,
      item,
      context,
      expected: rankScore(algorithm, item, context),
    })),
  ),
)

const base = initialSm2State(new Date(now))
const review = [
  base,
  { ...base, repetitions: 1, interval_days: 1, ease_factor: 2.6 },
  { ...base, repetitions: 2, interval_days: 6, ease_factor: 2.5 },
  { ...base, repetitions: 5, interval_days: 35, ease_factor: 1.35, lapses: 3 },
].flatMap((state) =>
  [0, 1, 2, 3, 4, 5].map((grade) => ({
    state,
    grade,
    now: new Date(now),
    expected: reviewSm2(state, grade, { now: new Date(now) }),
  })),
)

const quiz = [
  [
    {
      kind: 'multi-choice',
      payload: { correctIndices: [1], optionCount: 4 },
      points: 10,
    },
    [1],
    {},
  ],
  [
    {
      kind: 'multi-choice',
      payload: { correctIndices: [1, 3], optionCount: 6, allowPartial: true },
      points: 6,
      timeLimitMs: 2000,
    },
    [1, 2, 2, -1, 1.5, 100],
    { elapsedMs: 1000 },
  ],
  [
    { kind: 'true-false', payload: { correct: false }, timeLimitMs: 1000 },
    false,
    { elapsedMs: 0 },
  ],
  [
    { kind: 'type-answer', payload: { acceptedAnswers: ['Café   au lait'] } },
    '  CAFE AU LAIT ',
    {},
  ],
  [
    {
      kind: 'type-answer',
      payload: { acceptedAnswers: ['colour'], match: { maxEditDistance: 1 } },
    },
    'color',
    {},
  ],
  [
    {
      kind: 'type-answer',
      payload: { acceptedAnswers: ['a'], match: { maxEditDistance: 1 } },
    },
    '🙃',
    {},
  ],
  [
    {
      kind: 'fill-blank',
      payload: {
        blanks: [
          { acceptedAnswers: ['Estonia'] },
          { acceptedAnswers: ['Tallinn'] },
        ],
      },
      points: 4,
    },
    [' estonia '],
    {},
  ],
  [
    {
      kind: 'fill-blank',
      payload: {
        blanks: [
          { acceptedAnswers: ['Estonia'] },
          { acceptedAnswers: ['Tallinn'] },
        ],
        allowPartial: false,
      },
    },
    ['estonia', 'another'],
    {},
  ],
  [{ kind: 'numeric', payload: { correct: 42, tolerance: 0.125 } }, 42.125, {}],
  [{ kind: 'numeric', payload: { correct: 42, tolerance: 0.125 } }, 42.126, {}],
  [
    { kind: 'matching', payload: { pairs: { a: 'letter', b: 'word' } } },
    { a: 'letter' },
    {},
  ],
  [
    {
      kind: 'matching',
      payload: { pairs: { a: 'letter' }, allowPartial: false },
    },
    { a: 'word' },
    {},
  ],
].map(([question, answer, options]) => ({
  question,
  answer,
  options,
  expected: gradeAnswer(question, answer, options),
}))

const generated = JSON.stringify({ slug, rank, review, quiz }, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if ((await readFile(output, 'utf8')) !== generated) {
    throw new Error(
      'Rust utility contract cases have drifted. Run rust/scripts/sync-utility-contracts.mjs.',
    )
  }
} else {
  await writeFile(output, generated)
}
