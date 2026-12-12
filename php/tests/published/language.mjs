import { setProvider } from '@molecule/api-ai'
import { provider as classifier } from '@molecule/api-ai-classification-llm'
import { createProvider } from '@molecule/api-ai-summarization-llm'
let calls, queue
setProvider('test', {
  async *chat(params) {
    calls.push(structuredClone(params))
    const s = queue.shift()
    if (s === null) {
      yield { type: 'error', message: 'Bad input', errorKey: 'test.input' }
      return
    }
    yield { type: 'text', content: s.slice(0, 2) }
    yield { type: 'text', content: s.slice(2) }
    yield { type: 'done', usage: { inputTokens: 9, outputTokens: 3 } }
  },
})
const cases = { classify: [], summarize: [] }
for (const [method, inputs] of Object.entries({
  classify: [
    [{ labels: [] }],
    [{ provider: 'missing' }],
    [{}, null],
    [{}, 'invalid'],
    [{}, '{"scores":[1]}'],
    [{}, 'prefix {"scores":{"red":2,"green":"0.4","other":1}} extra'],
    [
      { model: 'custom', provider: 'test', multiLabel: true, instructions: 'Use colors.' },
      '~~~\n```json\n{"scores":{"red":-1,"green":1,"blue":1}}\n```',
    ],
    [{ labels: ['}', '黄'] }, '{"scores":{"}":0.4,"黄":0.8}}'],
  ],
  summarize: [
    [{ provider: 'missing' }],
    [{}, null],
    [{}, '  A short answer.  '],
    [{ model: 'other', focus: 'facts', maxLength: 5, format: 'bullets' }, '- red\n- blue'],
    [
      { format: 'tldr', provider: 'test' },
      '<think>discard</think> Summary: **A short sentence.** Another.',
    ],
    [{ maxWords: 4 }, 'A wordy answer including extra words.', 'Just the.', 'A short answer.'],
    [{ maxWords: 2, attempts: 2 }, 'Not complete', ''],
    [{ sentences: 2, maxWords: 3, attempts: 1 }, 'First sentence. And a longer one.'],
    [{ maxWords: 2, attempts: 2 }, 'This is a long answer.', 'A shorter answer.'],
    [
      { sentences: 2 },
      '**Summary**: [Read](https://example.org) *this*. “Next sentence!” Last one.',
    ],
  ],
})) {
  for (const [opts, ...answers] of inputs) {
    const input = {
      text: 'Read this.',
      ...(method === 'classify' ? { labels: ['red', 'green', 'blue'] } : {}),
      ...opts,
    }
    calls = []
    queue = [...answers]
    const item = { input, answers, calls }
    try {
      item.result = await (
        method === 'classify' ? classifier : createProvider({ model: 'default' })
      )[method](input)
    } catch (e) {
      item.error = e.message
    }
    cases[method].push(item)
  }
}
console.log(JSON.stringify(cases))
