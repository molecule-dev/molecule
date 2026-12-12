import * as api from '@molecule/api-quiz-grading'
const sets = [
  [
    'multi-choice',
    { correctIndices: [0, 2, 2], optionCount: 5 },
    [[0, 2], [], [0, 2, 3], [0, 2, 5, -2, 2.4], [2, 2], [0, 1], [1, 3]],
  ],
  ['true-false', { correct: false }, [false, true, 0]],
  [
    'type-answer',
    { acceptedAnswers: ['Lyon', 'Café noir'], match: { maxEditDistance: 1 } },
    ['lyon', '  CAFE   noir ', 'lyo', 'Lynox', '', null],
  ],
  [
    'fill-blank',
    { blanks: [{ acceptedAnswers: ['a', 'b'] }, { acceptedAnswers: ['c'] }] },
    [[], ['B'], ['a', 'c'], ['a', 'b']],
  ],
  [
    'matching',
    { pairs: { one: 'a', two: 'b' } },
    [{}, { one: 'a' }, { two: 'b', one: 'a' }, { one: 'b', two: 'a' }],
  ],
  ['numeric', { correct: 3.5, tolerance: 0.25 }, [3.26, 3.75, 3.751, '3.5', null]],
]
const questions = [],
  cases = []
for (const [kind, payload, answers] of sets) {
  const grader =
    'grade' +
    kind
      .split('-')
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join('')
  const variants = ['multi-choice', 'matching', 'fill-blank'].includes(kind)
    ? [payload, { ...payload, allowPartial: true }, { ...payload, allowPartial: false }]
    : [payload]
  for (const input of variants) {
    const q = { id: 'a', kind, payload: input, points: 7, timeLimitMs: 1000 }
    for (const test of [
      q,
      { ...q, points: -1 },
      { ...q, timeLimitMs: 0 },
      { ...q, extra: 1 },
      { ...q, payload: {} },
      { ...q, payload: { ...input, other: true } },
      ...Object.keys(input).map((k) => ({ ...q, payload: { ...input, [k]: null } })),
    ]) {
      questions.push([test, api.questionSchema.safeParse(test).success])
    }
    for (const answer of answers) {
      const graded = api[grader](input, answer)
      for (const opts of [
        {},
        { elapsedMs: 300 },
        { elapsedMs: 1050, speedBonusMaxFactor: 3 },
        { elapsedMs: 0, speedBonusMaxFactor: 0 },
      ]) {
        cases.push({ question: q, answer, graded, opts, result: api.gradeAnswer(q, answer, opts) })
      }
    }
  }
}
const strings = [
  '',
  '  A  be\t Cé ',
  ' 😄',
  '🤣',
  'abc',
  'İstanbul',
  '\u00a0á\u00a0',
  'e\u0301',
  'Straße',
]
const normalized = strings.flatMap((s) =>
  [
    {},
    { trim: false },
    { caseInsensitive: false, accentFold: false },
    { collapseWhitespace: false },
  ].map((o) => [s, o, api.normalizeText(s, o)]),
)
const distances = strings.flatMap((s) => strings.map((t) => [s, t, api.editDistance(s, t)]))
const speed = [null, -1, 0, 500, 1300].flatMap((e) =>
  [null, -100, 0, 1000].flatMap((t) =>
    [-1, 0, 0.5, 2].map((m) => [[e, t, m], api.computeSpeedFactor(e, t, m)]),
  ),
)
const options = [
  {},
  { elapsedMs: 1 },
  { elapsedMs: -1 },
  { extra: 1 },
  { speedBonusMaxFactor: 0 },
].map((x) => [x, api.gradeOptionsSchema.safeParse(x).success])
const results = [
  {},
  { is_correct: true, points_earned: 1 },
  { is_correct: true, points_earned: -1 },
  { is_correct: false, points_earned: 0, explanation: 2 },
].map((x) => [x, api.gradeResultSchema.safeParse(x).success])
console.log(JSON.stringify({ cases, questions, normalized, distances, speed, options, results }))
