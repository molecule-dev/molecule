import { setProvider } from '@molecule/api-ai'
import { composeEmail } from '@molecule/api-ai-email-composer'
import { extractFields, missingRequiredFields } from '@molecule/api-ai-document-extraction'
import { generateQuiz, gradeResponses } from '@molecule/api-ai-quiz-generation'
const calls = [],
  examples = []
let raw
setProvider({
  name: 'fixture',
  async *chat(input) {
    calls.push(input)
    yield { type: 'text', content: raw.slice(0, 5) }
    yield { type: 'text', content: raw.slice(5) }
  },
})
async function run(kind, input, text, fn) {
  raw = text
  const result = await fn(input)
  examples.push({
    kind,
    input,
    text,
    result,
    call: calls.pop(),
    ...(kind === 'extract' ? { missing: missingRequiredFields(result, input.fields) } : {}),
  })
  return result
}
for (const [i, tone] of [
  undefined,
  'professional',
  'friendly',
  'concise',
  'persuasive',
  'apologetic',
  'enthusiastic',
].entries()) {
  await run(
    'compose',
    {
      brief: 'Reply to André',
      tone,
      ...(i
        ? {
            length: ['short', 'medium', 'long'][i % 3],
            audience: 'Readers',
            inReplyTo: { body: 'Hello' },
            senderName: 'Alex',
            model: 'test',
          }
        : {}),
    },
    i ? '```json\n{"subject":"a","body":"b"}\n```' : 'malformed',
    composeEmail,
  )
}
const fields = ['count', 'name', 'flag', 'optional'].map((name, i) => ({
  name,
  type: ['number', 'string', 'boolean', 'string'][i],
  description: 'Field ' + i,
  required: i !== 3,
}))
await run('extract', { text: 'doc', fields }, 'invalid', extractFields)
await run(
  'extract',
  { text: 'doc', fields, context: 'invoice', model: 'test', temperature: 0.1 },
  'prefix {"data":{"count":0,"name":null,"flag":false}} suffix',
  extractFields,
)
const empty = await run('quiz', { source: 'example' }, 'invalid', generateQuiz)
const quiz = await run(
  'quiz',
  {
    source: 'example',
    types: ['short_answer'],
    questionCount: 2,
    difficulty: 'hard',
    model: 'test',
  },
  JSON.stringify({
    questions: [
      { id: 'q1', type: 'short_answer', prompt: 'Q', answer: 'A' },
      { id: 'q2', type: 'multiple_choice', prompt: 'Q2', answer: 'A', options: ['A', 'B'] },
    ],
  }),
  generateQuiz,
)
await run('grade', { quiz: empty, responses: [] }, 'invalid', gradeResponses)
await run(
  'grade',
  { quiz, responses: [{ question_id: 'q1', submitted: 'A' }] },
  'prefix [{"question_id":"q1","score":0.756}]',
  gradeResponses,
)
console.log(JSON.stringify(examples))
