import { setProvider } from '@molecule/api-ai'
import { extractFields, missingRequiredFields } from '@molecule/api-ai-document-extraction'
import { composeEmail } from '@molecule/api-ai-email-composer'
import { generateQuiz, gradeResponses } from '@molecule/api-ai-quiz-generation'
const calls = []
let raw
setProvider({
  name: 'fixture',
  async *chat(options) {
    calls.push(options)
    yield { type: 'text', content: raw.slice(0, 4) }
    yield { type: 'usage' }
    yield { type: 'text', content: raw.slice(4) }
  },
})
const cases = []
async function run(kind, options, reply) {
  raw = reply
  const result = await { extractFields, composeEmail, generateQuiz, gradeResponses }[kind](options)
  cases.push({
    kind,
    options,
    reply,
    result,
    request: calls.pop(),
    missing: kind === 'extractFields' ? missingRequiredFields(result, options.fields) : null,
  })
}
const fields = [
  { name: 'total', type: 'number', description: 'sum', required: true },
  { name: 'date', type: 'date', description: 'due', required: true },
  { name: 'memo', type: 'string', description: 'remark' },
]
await run(
  'extractFields',
  { text: 'total: 0', fields, context: 'bill', temperature: 0.1, model: 'fixture' },
  'before {"data":{"total":0,"date":null}} after',
)
await run('extractFields', { text: 'none', fields }, 'invalid')
await run('composeEmail', { brief: 'brief' }, 'not json')
for (const tone of [
  'professional',
  'enthusiastic',
  'friendly',
  'concise',
  'persuasive',
  'apologetic',
])
  await run(
    'composeEmail',
    {
      brief: 'request',
      tone,
      length: tone === 'friendly' ? 'long' : 'short',
      audience: 'team',
      model: 'fixture',
      senderName: 'Alex',
      inReplyTo: { body: 'hi', subject: 'topic' },
    },
    'before ' +
      String.fromCharCode(96).repeat(3) +
      'JSON\n{"subject":"hi","body":"ok"}\n' +
      String.fromCharCode(96).repeat(3) +
      ' after',
  )
const quiz = {
  questions: [
    { type: 'short_answer', prompt: 'what?', id: 'q1', answer: 'yes', explanation: 'x' },
    { id: 'q2', type: 'multiple_choice', answer: 'B', prompt: 'pick', options: ['A', 'B'] },
  ],
}
await run('generateQuiz', { source: 'none' }, 'invalid')
await run(
  'generateQuiz',
  { source: 'example', questionCount: 2, types: ['short_answer'], difficulty: 'easy' },
  JSON.stringify(quiz),
)
await run(
  'gradeResponses',
  { quiz, responses: [{ question_id: 'q1', submitted: 'yes' }] },
  'answer [{"score":0.456},{"score":1}]',
)
await run('gradeResponses', { quiz: { questions: [] }, responses: [] }, 'invalid')
console.log(JSON.stringify(cases))
