import * as quiz from '@molecule/api-quiz-grading'
import { readFile } from 'node:fs/promises'
const { quiz: cases } = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/contract.json', import.meta.url)),
)
const functions = {
  'true-false': 'TrueFalse',
  'multi-choice': 'MultiChoice',
  'fill-blank': 'FillBlank',
  'type-answer': 'TypeAnswer',
  numeric: 'Numeric',
  matching: 'Matching',
}
const schemas = []
const sample = (name, value) => {
  const key = functions[name]
  const schema = key ? key[0].toLowerCase() + key.slice(1) + 'Payload' : name
  schemas.push({ name, value, valid: quiz[schema + 'Schema'].safeParse(value).success })
}
const rows = cases.map(({ question, answer, options }) => {
  const grade = quiz.gradeAnswer(question, answer, options)
  const { kind, payload } = question
  for (const [name, value] of [
    ['question', question],
    [kind, payload],
    ['gradeOptions', options],
    ['gradeResult', grade],
  ]) {
    sample(name, value)
    sample(name, { ...value, extra: true })
    for (const key of Object.keys(value)) sample(name, { ...value, [key]: null })
  }
  const raw = quiz['grade' + functions[kind]](payload, answer)
  return { grade, raw }
})
for (const name of ['textMatchOptions', 'fuzzyMatchOptions']) {
  for (const value of [
    {},
    { trim: true },
    { caseInsensitive: 'yes' },
    { maxEditDistance: 0 },
    { maxEditDistance: -1 },
  ])
    sample(name, value)
}
const strings = ['', '  Éléphant  🐘', 'CAFÉ\t\n text ', '🐘', '🐅', 'κινητΟΣ']
const pairs = strings.flatMap((a) => strings.map((b) => [a, b, quiz.editDistance(a, b)]))
const normalized = strings.map((s) => [s, quiz.normalizeText(s)])
console.log(JSON.stringify({ rows, schemas, pairs, normalized }))
