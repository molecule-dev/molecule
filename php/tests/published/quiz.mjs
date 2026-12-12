import { readFile } from 'node:fs/promises'

import * as quiz from '@molecule/api-quiz-grading'

const fixture = JSON.parse(
  await readFile(new URL('../../data/utility-contracts.json', import.meta.url), 'utf8'),
)
const grades = fixture.quiz.map(({ question, answer, options }) => ({
  question,
  answer,
  options,
  expected: quiz.gradeAnswer(question, answer, options),
}))

for (const [kind, payload, answers] of [
  [
    'multi-choice',
    { correctIndices: [0, 2], optionCount: 5, allowPartial: true },
    [[0, 2, '3', false, null, 1.5], [], [2, 2, 1, 8], [0, 2, 4]],
  ],
  ['true-false', { correct: false }, [true, false, null, 0]],
  [
    'type-answer',
    { acceptedAnswers: ['Paris', 'Pâris!'], match: { maxEditDistance: 1 } },
    ['Paris!', 'pariss', 'paris  ', null, ''],
  ],
  [
    'fill-blank',
    { blanks: [{ acceptedAnswers: ['a'] }, { acceptedAnswers: ['b'] }] },
    [[], ['A'], ['A', ' B '], ['b', 'a']],
  ],
  ['numeric', { correct: 42, tolerance: 0.5 }, [41.5, 42.5, 42.51, null, '42']],
  [
    'matching',
    { pairs: { left: 'L', right: 'R' } },
    [null, { left: 'L' }, { left: 'L', right: 'R' }],
  ],
]) {
  for (const answer of answers)
    for (const elapsedMs of [0, 200, 500, 501]) {
      const question = { kind, payload, timeLimitMs: 500, points: 5 }
      const options = { elapsedMs, speedBonusMaxFactor: 0.25 }
      grades.push({
        question,
        answer,
        options,
        expected: quiz.gradeAnswer(question, answer, options),
      })
    }
}
const schemas = []
for (const [name, values] of Object.entries({
  textMatchOptions: [{ trim: true }, { trim: 1 }, { collapseWhitespace: false }],
  fuzzyMatchOptions: [{ maxEditDistance: 2 }, { maxEditDistance: 1.5 }, { maxEditDistance: -1 }],
  multiChoicePayload: [
    { correctIndices: [0], optionCount: 1 },
    { correctIndices: [-1], optionCount: 2 },
  ],
  trueFalsePayload: [{ correct: true }, { correct: 0 }],
  typeAnswerPayload: [{ acceptedAnswers: [] }, { acceptedAnswers: ['ok'] }],
  fillBlankPayload: [{ blanks: [] }, { blanks: [{ acceptedAnswers: ['a'] }] }],
  numericPayload: [
    { correct: 0, tolerance: 0 },
    { correct: 0, tolerance: -1 },
  ],
  matchingPayload: [{ pairs: { a: 'b' } }, { pairs: { a: 2 } }],
})) {
  for (const input of values)
    schemas.push({ name, input, valid: quiz[name + 'Schema'].safeParse(input).success })
}
for (const { question, options, expected } of grades) {
  for (const [name, value] of [
    ['question', question],
    ['gradeOptions', options],
    ['gradeResult', expected],
  ]) {
    for (const input of [value, { ...value, extra: true }])
      schemas.push({ name, input, valid: quiz[name + 'Schema'].safeParse(input).success })
  }
  for (const payload of [{}, { ...question.payload, unknown: true }]) {
    const input = { ...question, payload }
    schemas.push({ name: 'question', input, valid: quiz.questionSchema.safeParse(input).success })
  }
}
const normalized = [' A\u00A0  café! ', 'ＦＯＯ', 'İstanbul', '\uFEFF hello\t world'].flatMap(
  (text) =>
    [{}, { trim: false, accentFold: false, caseInsensitive: false }].map((options) => ({
      text,
      options,
      result: quiz.normalizeText(text, options),
    })),
)
const distances = [
  ['', '⚡'],
  ['🙃', 'a'],
  ['東京', '京都'],
  ['kitten', 'sitting'],
].map(([a, b]) => [a, b, quiz.editDistance(a, b)])
process.stdout.write(JSON.stringify({ grades, schemas, normalized, distances }))
