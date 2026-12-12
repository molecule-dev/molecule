/** Generate deterministic Rust contract cases using the current TypeScript utilities. */
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

const upstream = new URL('../../packages/api/utilities/', import.meta.url)
const output = new URL('../crates/utilities/data/contract.json', import.meta.url)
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
  { valueAtTime },
  { expandOccurrences, nextOccurrence },
  { fingerprintError },
  { groupErrors },
  { parseStackFrames },
  { isUuid },
  { isEmail },
  { sha1Split },
  { findCountForSuffix },
] = await Promise.all(
  [
    'slug/src/slugify.ts',
    'rank-score/src/dispatch.ts',
    'spaced-repetition/src/sm2.ts',
    'quiz-grading/src/engine.ts',
    'animation-renderer/src/interpolate.ts',
    'recurring-schedule/src/engine.ts',
    'stack-fingerprint/src/fingerprintError.ts',
    'stack-fingerprint/src/groupErrors.ts',
    'stack-fingerprint/src/parseStackFrames.ts',
    'validation/src/isUuid.ts',
    'validation/src/isEmail.ts',
    'breach-check/src/sha1Prefix.ts',
    'breach-check/src/checkPassword.ts',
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

const animation = [
  [],
  [{ time: 1, value: 'blue' }],
  ...['linear', 'step', 'ease-in', 'ease-out', 'ease-in-out'].map((easing) => [
    { time: 0, value: 0, easing },
    { time: 1, value: 8 },
  ]),
  [
    { time: 0, value: '#f00' },
    { time: 1, value: '#0000ff00' },
  ],
  [
    { time: 0, value: 'red' },
    { time: 1, value: 'blue' },
  ],
  [
    { time: 0, value: 2 },
    { time: 1, value: 'auto' },
    { time: 1, value: 4 },
    { time: 2, value: 8 },
  ],
].map((track) => ({
  track,
  samples: [-1, 0, 0.25, 0.5, 0.75, 1, 1.5, 2].map((t) => [t, valueAtTime(track, t) ?? null]),
}))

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
  [{ kind: 'true-false', payload: { correct: false }, timeLimitMs: 1000 }, false, { elapsedMs: 0 }],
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
        blanks: [{ acceptedAnswers: ['Estonia'] }, { acceptedAnswers: ['Tallinn'] }],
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
        blanks: [{ acceptedAnswers: ['Estonia'] }, { acceptedAnswers: ['Tallinn'] }],
        allowPartial: false,
      },
    },
    ['estonia', 'another'],
    {},
  ],
  [{ kind: 'numeric', payload: { correct: 42, tolerance: 0.125 } }, 42.125, {}],
  [{ kind: 'numeric', payload: { correct: 42, tolerance: 0.125 } }, 42.126, {}],
  [{ kind: 'matching', payload: { pairs: { a: 'letter', b: 'word' } } }, { a: 'letter' }, {}],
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

const recurrence = [
  [
    { frequency: 'DAILY', startDate: '2000-01-01T10:30:00Z' },
    { start: '2026-03-07T00:00:00Z', end: '2026-03-12T00:00:00Z' },
    { maxOccurrences: 3 },
  ],
  [
    {
      frequency: 'DAILY',
      startDate: '2026-03-07T10:30:00+02:00',
      interval: 2,
      until: '2026-03-11T08:30:00Z',
    },
    { start: '2026-03-07T00:00:00Z', end: '2026-03-12T00:00:00Z' },
    {},
  ],
  [
    {
      frequency: 'WEEKLY',
      startDate: '2026-01-07T09:00:00Z',
      interval: 2,
      byDay: ['FR', 'MO', 'WE'],
      count: 6,
    },
    { start: '2026-01-08T00:00:00Z', end: '2026-02-01T00:00:00Z' },
    {},
  ],
  [
    { frequency: 'WEEKLY', startDate: '2026-01-04T20:30:00Z', count: 4 },
    { start: '2026-01-04T20:30:00Z', end: '2026-01-25T20:30:00Z' },
    {},
  ],
  [
    { frequency: 'MONTHLY', startDate: '2026-01-31T11:45:00Z', count: 5 },
    { start: '2026-01-01T00:00:00Z', end: '2026-08-01T00:00:00Z' },
    {},
  ],
  [
    {
      frequency: 'MONTHLY',
      startDate: '2026-01-01T11:45:00Z',
      byMonthDay: [-1, 1],
      byDay: ['MO', 'FR'],
    },
    { start: '2026-03-01T00:00:00Z', end: '2026-09-01T00:00:00Z' },
    {},
  ],
  [
    { frequency: 'YEARLY', startDate: '2024-02-29T11:45:00Z', count: 4 },
    { start: '2024-01-01T00:00:00Z', end: '2037-01-01T00:00:00Z' },
    {},
  ],
  [
    {
      frequency: 'YEARLY',
      startDate: '2026-01-01T11:45:00Z',
      byMonth: [4, 2],
      byMonthDay: [1, -1],
      count: 5,
    },
    { start: '2026-01-01T00:00:00Z', end: '2028-01-01T00:00:00Z' },
    {},
  ],
].map(([rule, window, options]) => ({
  rule,
  window,
  options,
  expanded: expandOccurrences(rule, window, options),
  next: nextOccurrence(rule, window.start, options),
}))

const errors = [
  {
    type: 'TypeError',
    message: 'User 17 not found',
    stack:
      'TypeError: fixture\n    at Object.load [as find] (file:///tmp/first/app/src/cache.abc123def.js:17:4)\n    at node:internal/module:4:2',
  },
  {
    type: 'TypeError',
    message: 'User 42 not found',
    stack:
      'TypeError: fixture\n    at Module.load (C:\\work\\src\\cache-aaaa1234.js:72:1)\n    at node:internal/module:4:2',
  },
  { type: 'RangeError', message: 'fixture only' },
  {
    type: 'SyntaxError',
    stack: 'at eval (eval at outer (file.js:1:1), <anonymous>:1:1)\n  at <anonymous>',
  },
  {
    type: 'TypeError',
    stack:
      'load@https://example.test/assets/app.js?t=8:5:8\n@file:///src/app.ts:2:1\nunknown fixture frame',
  },
  {
    stack: 'Error\n    at fn (/app/node_modules/@scope/package@3.2.1/lib/x.js:1:2)',
  },
]
const stack = errors.flatMap((input) =>
  [{}, { includeType: false, includeMessage: true, topFrames: 1 }, { topFrames: 0 }].map(
    (options) => ({
      input,
      options,
      frames: parseStackFrames(input.stack),
      expected: fingerprintError(input, options),
    }),
  ),
)
const groups = groupErrors(errors)

const validation = {
  uuid: [
    '00000000-0000-0000-0000-000000000000',
    'a1234567-B123-4ABC-A456-a123456789ab',
    '01234567-0123-7000-8000-0123456789ab',
    '01234567-0123-5000-7000-0123456789ab',
    '01234567-0123-5000-8000-0123456789ab\n',
    '012345670123500080000123456789ab',
    '',
  ].map((input) => ({ input, expected: isUuid(input) })),
  email: [
    'a@b.c',
    'Alice.Bob+test@sub.example.test',
    '"quoted@local"@example.test',
    '""@example.test',
    '"x\ny"@example.test',
    'alice..bob@example.test',
    'alice@[192.0.2.1]',
    'alice@[999.1.1.1',
    'alice@192.0.2.1]',
    'zoë@exämple.test',
    'alice\ufeff@example.test',
    'alice\u0085@example.test',
    'alice@example.test\n',
    'alice@.example',
    'alice@example.',
    'alice@example.test@other.test',
  ].flatMap((input) =>
    [false, true].map((strict) => ({ input, strict, expected: isEmail(input, strict) })),
  ),
}
const breach = ['rust-contract', 'rust-café🔐', 'rust-\u0000fixture'].map((input) => {
  const { prefix, suffix } = sha1Split(input)
  return {
    input,
    prefix,
    suffix,
    cases: [
      `other:3\r\n${suffix.toLowerCase()}: 108junk\r\n`,
      `${suffix}:0`,
      `${suffix}:-1`,
      'bad line',
    ].map((body) => ({
      body,
      expected: findCountForSuffix(body, suffix),
    })),
  }
})

const raw = JSON.stringify(
  {
    slug,
    rank,
    review,
    quiz,
    recurrence,
    stack,
    groups,
    validation,
    breach,
    animation,
  },
  null,
  2,
)
const generated = execFileSync(
  'npm',
  [
    'exec',
    '--yes',
    '--prefer-offline',
    '--package=prettier@3.9.10',
    '--',
    'prettier',
    '--no-config',
    '--parser',
    'json',
    '--print-width',
    '100',
  ],
  { input: raw, encoding: 'utf8' },
)
if (process.argv.includes('--check')) {
  if ((await readFile(output, 'utf8')) !== generated) {
    throw new Error(
      'Rust utility contract cases have drifted. Run rust/scripts/sync-utility-contracts.mjs.',
    )
  }
} else if (process.argv.includes('--stdout')) {
  process.stdout.write(generated)
} else {
  await writeFile(output, generated)
}
