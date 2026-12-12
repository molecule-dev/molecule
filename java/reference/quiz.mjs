import {
  gradeAnswer,
  questionSchema,
  gradeOptionsSchema,
  gradeResultSchema,
  editDistance,
  normalizeText,
} from '@molecule/api-quiz-grading'
const rows = []
for (const [kind, payload, answers] of [
  [
    'multi-choice',
    { correctIndices: [1, 3], optionCount: 5, allowPartial: true },
    [[], [1, 3, 3], [1], [1, 2], [-1, 1, 7, 3, 0.5]],
  ],
  ['true-false', { correct: true }, [true, false]],
  [
    'type-answer',
    { acceptedAnswers: ['Crème brûlée', 'gelato'], match: { maxEditDistance: 1 } },
    ['  CREME\tbrulee ', 'GELAT', 'gelatos', 'wrong', ''],
  ],
  [
    'fill-blank',
    { blanks: [{ acceptedAnswers: ['A'] }, { acceptedAnswers: ['B', 'bee'] }] },
    [[], ['á'], ['a', ' Bee '], ['', 'B']],
  ],
  [
    'matching',
    { pairs: { one: 'first', two: 'second' } },
    [{}, { one: 'first' }, { one: 'first', two: 'second' }, { one: 'second', two: 'first' }],
  ],
  ['numeric', { correct: 2.5, tolerance: 0.25 }, [2.25, 2.5, 2.751, null, '2.5']],
]) {
  for (const override of 'allowPartial' in payload || kind === 'fill-blank' || kind === 'matching'
    ? [{}, { allowPartial: false }]
    : [{}]) {
    for (const answer of answers) {
      for (const options of [
        {},
        { elapsedMs: 0 },
        { elapsedMs: 500 },
        { elapsedMs: 1100 },
        { elapsedMs: 100, speedBonusMaxFactor: 0 },
      ]) {
        const question = questionSchema.parse({
          kind,
          payload: { ...payload, ...override },
          points: 4,
          timeLimitMs: 1000,
        })
        const expected = gradeResultSchema.parse(
          gradeAnswer(question, answer, gradeOptionsSchema.parse(options)),
        )
        rows.push({ question, answer, options, expected })
      }
    }
  }
}
const texts = []
for (const value of ['  Çà \n là  ', '\ufeffÁ   B', '🤔東京', 'cafe\u0301', ''])
  for (const options of [
    {},
    { caseInsensitive: false, accentFold: false },
    { trim: false, collapseWhitespace: false },
  ])
    texts.push({
      value,
      options,
      normalized: normalizeText(value, options),
      distance: editDistance(value, 'café'),
    })
console.log(JSON.stringify({ rows, texts }))
