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
const schemas = []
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
