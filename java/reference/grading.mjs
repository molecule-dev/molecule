import * as p from '@molecule/api-quiz-grading'
const rows = [],
  checks = [],
  texts = []
const inputs = [
  ' Café ',
  'CAFÉ',
  '  CAfe\u0301',
  'CAFE',
  ' Caffé',
  '😃',
  '😀',
  '\t A\nB   ',
  'A B',
  '\uFEFF',
  'ΕΛΛΗΝΙΚΌΣ',
  '東京',
  '',
]
for (let n = 0; n < 128; n++) {
  const allowPartial = [undefined, true, false][n % 3]
  const match = {
    trim: !!(n & 1),
    caseInsensitive: !!(n & 2),
    collapseWhitespace: !!(n & 4),
    accentFold: !!(n & 8),
  }
  const x = inputs[n % inputs.length],
    y = inputs[(n + 3) % inputs.length]
  texts.push({ x, y, match, normalized: p.normalizeText(x, match), distance: p.editDistance(x, y) })
  const cases = [
    [
      'multi-choice',
      { correctIndices: [0, 1, 1], optionCount: 5, allowPartial },
      [-1, 0, 1, 1, 2, 4, 0.5, 50].filter((_, i) => n & (1 << i)),
      p.gradeMultiChoice,
    ],
    ['true-false', { correct: !!(n % 2) }, !!(n % 3), p.gradeTrueFalse],
    [
      'numeric',
      { correct: -3, tolerance: n % 4 },
      [null, '3', -3, -2.5, 0, 10][n % 6],
      p.gradeNumeric,
    ],
    [
      'type-answer',
      { acceptedAnswers: ['Café', '😃', 'A B'], match: { ...match, maxEditDistance: n % 4 } },
      x,
      p.gradeTypeAnswer,
    ],
    [
      'fill-blank',
      {
        blanks: [{ acceptedAnswers: ['Café'] }, { acceptedAnswers: ['YES'] }],
        match,
        allowPartial,
      },
      [x, n % 2 ? 'YES' : 'no'],
      p.gradeFillBlank,
    ],
    [
      'matching',
      { pairs: { a: 'x', b: 'y', c: 'z' }, allowPartial },
      { a: 'x', b: n % 2 ? 'y' : 'z', c: n % 5 ? 'z' : 'x' },
      p.gradeMatching,
    ],
  ]
  for (const [kind, payload, answer, grader] of cases) {
    const q = { kind, payload, timeLimitMs: n % 5 ? 300 : 0, points: n % 3 ? 2.5 : undefined }
    const options = {
      elapsedMs: n * 4,
      speedBonusMaxFactor: n % 3 === 0 ? undefined : (n % 4) * 0.1,
    }
    rows.push({
      q,
      options,
      answer,
      grade: grader(payload, answer),
      result: p.gradeAnswer(q, answer, options),
    })
    if (n < 12)
      for (const test of [
        q,
        { ...q, extra: 1 },
        { ...q, timeLimitMs: -1 },
        { ...q, id: null },
        { ...q, points: '1' },
        ...Object.keys(payload).flatMap((k) =>
          [null, -1, 3.2, [], true, {}, ['']].map((v) => ({
            ...q,
            payload: { ...payload, [k]: v },
          })),
        ),
      ])
        checks.push({ test, valid: p.questionSchema.safeParse(test).success })
  }
}
console.log(JSON.stringify({ rows, texts, checks }))
