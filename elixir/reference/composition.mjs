import { setProvider } from '@molecule/api-ai'
import { composeEmail } from '@molecule/api-ai-email-composer'
import { generateQuiz, gradeResponses } from '@molecule/api-ai-quiz-generation'
let reply, prompt
setProvider({
  async *chat(p) {
    prompt = p
    yield { type: 'thinking', content: 'skip' }
    yield { type: 'text', content: reply.slice(0, 2) }
    yield { type: 'text', content: reply.slice(2) }
  },
})
const cases = []
async function run(fn, opts, response) {
  reply = response
  const result = await fn({ ...opts, model: 'fixture' })
  cases.push({ opts, reply, result, prompt })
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
    composeEmail,
    {
      brief: 'Follow up',
      tone,
      ...(i
        ? {
            length: ['short', 'medium', 'long'][i % 3],
            senderName: 'Pat',
            audience: 'customer',
            inReplyTo:
              i === 1 ? { body: 'When?' } : { from: 'Sam', subject: 'Delivery', body: 'When?' },
          }
        : {}),
    },
    i === 3 ? 'failed' : 'draft {"subject":"Status","body":"Hi"} end',
  )
}
const quiz = {
  questions: [
    { id: 'a', type: 'short_answer', prompt: 'Q1', answer: 'yes' },
    { id: 'b', type: 'multiple_choice', prompt: 'Q2', options: ['a', 'b'], answer: 'b' },
  ],
}
for (const value of [JSON.stringify(quiz), 'invalid', 'null', '[{}]']) {
  await run(generateQuiz, { source: 'A paragraph' }, value)
  await run(
    generateQuiz,
    { source: 'B', difficulty: 'hard', questionCount: 3, types: ['short_answer', 'true_false'] },
    value,
  )
}
const responses = [
  { question_id: 'a', submitted: 'y' },
  { question_id: 'b', submitted: 'b' },
]
for (const value of [
  'prefix [{"score":0.255},{"score":1}] tail',
  '[{},{"score":0}]',
  'invalid',
  'null',
]) {
  await run(gradeResponses, { quiz, responses }, value)
}
await run(gradeResponses, { quiz: { questions: [] }, responses: [] }, '[]')
console.log(JSON.stringify(cases))
