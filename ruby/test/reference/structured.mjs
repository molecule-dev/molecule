import { setProvider } from '@molecule/api-ai'
import { provider } from '@molecule/api-ai-classification-llm'
import { createProvider, extractJsonObject } from '@molecule/api-ai-decisions-llm'
const calls = []
let answer
const adapter = {
  async *chat(request) {
    calls.push(request)
    if (answer === null) {
      yield { type: 'error', message: 'fixture error' }
      return
    }
    yield { type: 'text', content: answer.slice(0, 3) }
    yield { type: 'thinking', content: 'ignored' }
    yield { type: 'text', content: answer.slice(3) }
    yield { type: 'done', usage: { inputTokens: 9, outputTokens: 4, extra: 3 } }
  },
}
setProvider('fixture', adapter)
setProvider(adapter)
async function run(input, reply, config) {
  answer = typeof reply === 'object' && reply !== null ? JSON.stringify(reply) : reply
  calls.length = 0
  let outcome
  try {
    outcome = config ? await createProvider(config).decide(input) : await provider.classify(input)
  } catch (e) {
    outcome = { error: e.message }
  }
  return { input, config, reply: answer, calls: [...calls], outcome }
}
const common = { text: 'apple', labels: ['fruit', 'vegetable', 'other', 'unseen'] }
const classification = [
  await run(common, { scores: { fruit: '0.3', vegetable: 0.8, other: -1, unknown: 1 } }),
  await run(
    { ...common, provider: 'fixture', multiLabel: true, instructions: 'Fresh', model: 'test' },
    'ignored {} ```json\n{"scores":{"fruit":2,"vegetable":true,"other":"NaN"}}\n```',
  ),
  await run(common, 'preface {"scores":{"fruit":0.2,"other":0.2},"note":"} {"} trailing {}'),
  await run({ ...common, labels: ['toString', '__proto__', '雪'] }, '{"scores":{"雪":"0.4"}}'),
  await run({ ...common, labels: [] }, ''),
  await run({ ...common, provider: 'missing' }, ''),
]
for (const bad of ['private', '{', '{bad}', '{}', '{"scores":[]}', null])
  classification.push(await run(common, bad))
const input = {
  state: { fruit: 'apple' },
  questions: {
    fruit: { type: 'choice', instructions: 'Kind?', criteria: { apple: 'Apple', pear: 'Pear' } },
    size: { type: 'score', instructions: 'Size?', criteria: ['S', 'M', 'L'] },
    ripe: { type: 'yesNo', instructions: 'Ripe?', criteria: { yes: 'eat', no: 'wait' } },
  },
  minConfidence: 0.8,
}
const good = {
  fruit: { probabilities: { apple: 0.4, pear: 0.7 } },
  size: { probabilities: [0.2, 0.3, 0.5] },
  ripe: { probability: 0.3 },
}
const decisions = [
  await run(input, good, {}),
  await run(
    {
      ...input,
      state: 'abc',
      model: 'override',
      images: [{ mimeType: 'image/png', data: 'AA==' }],
    },
    { fruit: {}, size: {}, ripe: { probability: 0.5 } },
    { aiProvider: 'fixture', model: 'preset', temperature: 0 },
  ),
  await run(
    { ...input, minConfidence: null },
    {
      fruit: { probabilities: { apple: 'bad', pear: 4 } },
      size: { probabilities: [-1, '0.5', 1.2] },
      ripe: { probability: true },
    },
    { model: 'preset' },
  ),
  await run({}, good, {}),
  await run({ state: 'hello' }, good, {}),
  await run(input, good, { aiProvider: 'missing' }),
]
for (const bad of [{}, { ...good, ripe: {} }, 'nothing', '{bad}', 'a'.repeat(250), null])
  decisions.push(await run(input, bad, {}))
const objects = [
  'abc',
  '{} {}',
  'plain {"nested":{"value":"}"}} {}',
  '```JSON\n{"v":"a\\"{b"}\n```',
  '{not closed',
  'head { } tail',
  '{invalid}',
].map((s) => [s, extractJsonObject(s)])
console.log(JSON.stringify({ classification, decisions, objects }))
