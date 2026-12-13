import { setProvider } from '@molecule/api-ai'
import { composeEmail } from '@molecule/api-ai-email-composer'
import { generateQuiz, gradeResponses } from '@molecule/api-ai-quiz-generation'
import { extractFields, missingRequiredFields } from '@molecule/api-ai-document-extraction'
const cases = []
let events, request
setProvider({
  name: 'fixture',
  async *chat(params) {
    request = params
    yield* events
  },
})
async function run(method, options, raw) {
  events = [
    { type: 'text', content: raw.slice(0, 5) },
    { type: 'usage', content: 'skip' },
    { type: 'text', content: raw.slice(5) },
  ]
  const result = await { composeEmail, generateQuiz, gradeResponses, extractFields }[method](
    options,
  )
  const missing =
    method === 'extractFields' ? missingRequiredFields(result, options.fields) : undefined
  cases.push({ method, options, events, request, result: JSON.stringify(result), missing })
}
const code = String.fromCharCode(96).repeat(3)
await run('composeEmail', { brief: 'Update the team.' }, 'invalid')
for (const tone of [
  'professional',
  'friendly',
  'concise',
  'persuasive',
  'apologetic',
  'enthusiastic',
]) {
  for (const length of ['short', 'medium', 'long']) {
    await run(
      'composeEmail',
      {
        brief: 'Réunion lundi',
        audience: 'Colleagues',
        tone,
        length,
        senderName: 'Sam',
        inReplyTo: { body: 'Hello!' },
        model: 'fixture',
      },
      code + 'JSON\n{"subject":"ok","body":"Hi"}\n' + code,
    )
  }
}
const questions = [
  { type: 'multiple_choice', id: 'q1', prompt: 'What?', options: ['A', 'B'], answer: 'A' },
  { id: 'q2', prompt: 'Who?', type: 'short_answer', answer: 'Us' },
]
await run('generateQuiz', { source: 'sample' }, 'broken')
await run(
  'generateQuiz',
  { source: 'sample', types: ['short_answer'], difficulty: 'hard', questionCount: 2 },
  'Info: ' + JSON.stringify({ questions }) + ' end',
)
for (const raw of [
  'not json',
  'answer: [{"question_id":"q1","score":0.6666},{"question_id":"q2","score":1}]',
]) {
  await run(
    'gradeResponses',
    { quiz: { questions }, responses: [{ question_id: 'q1', submitted: 'A' }] },
    raw,
  )
}
await run('gradeResponses', { quiz: { questions: [] }, responses: [] }, '[]')
const fields = ['tax', 'amount', 'currency', 'memo'].map((name, i) => ({
  name,
  type: i > 1 ? 'string' : 'number',
  required: i < 3,
  description: 'Field ' + i,
}))
await run('extractFields', { fields, text: 'Sample' }, 'not JSON')
await run(
  'extractFields',
  { fields, text: 'Amount due', model: 'fixture', temperature: 0.2, context: 'invoice' },
  'prose {"data":{"tax":0,"currency":null,"amount":12.5}} end',
)
console.log(JSON.stringify(cases))
