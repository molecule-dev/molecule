import * as q from '@molecule/api-quiz-grading'
const rows = [],
  questions = []
function add(kind, payload, answers) {
  const question = { kind, payload, points: 5, timeLimitMs: 1000 }
  questions.push(
    question,
    { ...question, extra: 1 },
    { ...question, points: -1 },
    { ...question, payload: {} },
    { ...question, payload: { ...payload, extra: true } },
  )
  for (const answer of answers) {
    for (const options of [
      {},
      { elapsedMs: 0 },
      { elapsedMs: 333, speedBonusMaxFactor: 1 },
      { elapsedMs: 1500 },
    ]) {
      rows.push([question, answer, options, q.gradeAnswer(question, answer, options)])
    }
  }
}
const strings = ['', '  ', 'ÉtÉ', 'ETE', ' éte ', 'été!', '🌞', 'ÉT É', 'ete   bleu']
for (const allowPartial of [false, true]) {
  for (let mask = 0; mask < 16; mask++) {
    const indices = (i) => [0, 1, 2, 3].filter((n) => i & (1 << n))
    add('multi-choice', { optionCount: 4, correctIndices: indices(mask), allowPartial }, [
      ...Array.from({ length: 16 }, (_, i) => indices(i)),
      [-1, 0, 0, 3.2, 4],
    ])
  }
  add('matching', { pairs: { a: 'x', b: 'y' }, allowPartial }, [
    {},
    { a: 'x' },
    { a: 'x', b: 'y' },
    { b: 'x' },
  ])
  add(
    'fill-blank',
    {
      blanks: [{ acceptedAnswers: ['été', 'summer'] }, { acceptedAnswers: ['yes'] }],
      allowPartial,
    },
    [[], ['ete'], ['summer', 'YES'], ['', 'yes']],
  )
}
for (const match of [
  {},
  { maxEditDistance: 1 },
  { caseInsensitive: false },
  { accentFold: false },
  { trim: false },
  { collapseWhitespace: false },
])
  add('type-answer', { acceptedAnswers: ['été', 'ete bleu'], match }, strings)
add('numeric', { correct: 10, tolerance: 1 }, [null, '10', 8, 9, 10, 11, 11.01])
add('true-false', { correct: true }, [true, false])
const shapes = [
  {},
  null,
  { elapsedMs: 1 },
  { speedBonusMaxFactor: -1 },
  { is_correct: true, points_earned: 2 },
  { is_correct: 1, points_earned: 2 },
  { trim: true },
  { maxEditDistance: 1 },
  { maxEditDistance: 0.1 },
]
const valid = (n) => (schema) => schema.safeParse(n).success
process.stdout.write(
  JSON.stringify({
    rows,
    questions: questions.map((n) => [n, q.questionSchema.safeParse(n).success]),
    shapes: shapes.map((n) => [
      n,
      ...[
        q.gradeOptionsSchema,
        q.gradeResultSchema,
        q.textMatchOptionsSchema,
        q.fuzzyMatchOptionsSchema,
      ].map(valid(n)),
    ]),
    strings: strings.flatMap((a) =>
      strings.map((b) => [a, b, q.normalizeText(a), q.editDistance(a, b)]),
    ),
  }),
)
