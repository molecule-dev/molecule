import { setProvider as ai } from '@molecule/api-ai'
import { provider as classifier } from '@molecule/api-ai-classification-llm'
import { provider as rag } from '@molecule/api-ai-rag-llm'
import { provider as summarizer } from '@molecule/api-ai-summarization-llm'
import { provider as memory } from '@molecule/api-ai-vector-store-memory'
import { setProvider as vectors } from '@molecule/api-ai-vector-store'
import { setProvider as embeddings } from '@molecule/api-ai-embeddings'
vectors(memory)
const encode = (text) => (text.startsWith('a') ? [1, 0] : [0, 1])
embeddings({
  async embed({ input }) {
    return { embeddings: input.map(encode) }
  },
  async embedQuery(text) {
    return encode(text)
  },
  async embedDocuments(texts) {
    return texts.map(encode)
  },
})
const rows = []
let row
ai('fixture', {
  name: 'fixture',
  async *chat(params) {
    const n = row.calls.length
    row.calls.push(JSON.parse(JSON.stringify(params)))
    const text = row.responses[n % row.responses.length]
    if (text === null) {
      yield { type: 'error', message: 'fixture error' }
      return
    }
    yield { type: 'text', content: text.slice(0, 4) }
    yield { type: 'text', content: text.slice(4) }
    yield { type: 'done', usage: { inputTokens: 9 + n, outputTokens: 5 + n } }
  },
})
const samples = [
  '**Summary**: “New work ships. It supports tests.”',
  '<think>draft</think> [Coffee](https://example.test) *arrived*.',
  'No end',
  'Too many useless words in the first sentence to pass.',
  'Stops at the.',
  '`Short` reply!',
  '',
  null,
  'Another. More words. This is a new one.',
  '__New__ **work**. “It helps.”',
]
const outputs = [
  '{"scores":{"a":1.5,"b":-2}}',
  'Output: ```json\n{"scores":{"a":"0.4","b":"0.7","c":3}}\n```',
  '{"scores":{"a":true,"b":false}}',
  '{"scores":{"b":"x","a":[0.25]}}',
  'not-json',
  '{"scores":[]}',
  null,
  'answer {"scores":{"a":0.2,"b":0.2,"unknown":"quote }"}} extra',
  '{}',
  '{"scores":{"__proto__":0.5}}',
]
const collection = 'llm'
const documents = ['apple', 'bee', 'almond'].map((text, index) => ({
  id: String(index),
  text,
  metadata: { index },
}))
const indexed = await rag.ingest({ collection, documents, model: 'embedding' })
for (let i = 0; i < 180; i++) {
  if (i === 120) await rag.remove({ collection, ids: ['0', '1', '2'] })
  const options = {
    provider: i % 15 === 1 ? 'missing' : i % 3 ? 'fixture' : undefined,
    model: i % 2 ? 'demo' : undefined,
  }
  for (const [op, input, responses, run] of [
    [
      'classify',
      {
        ...options,
        text: 'Hello ' + i,
        labels: i % 13 ? ['a', 'b', '__proto__'] : [],
        instructions: i % 2 ? 'short' : undefined,
        multiLabel: i % 3 === 0,
      },
      [outputs[i % outputs.length]],
      (x) => classifier.classify(x),
    ],
    [
      'summarize',
      {
        ...options,
        text: 'Sample ' + i,
        format: ['tldr', 'bullets', 'paragraph'][i % 3],
        focus: i % 2 ? 'focus' : undefined,
        maxLength: i % 3 ? 25 : undefined,
        maxWords: i % 4 ? [3, 6, 9, 10, 153][i % 5] : undefined,
        sentences: i % 6 ? 1 + (i % 3) : undefined,
        attempts: 1 + (i % 4),
      },
      [samples[i % 10], samples[(i + 2) % 10], samples[(i + 5) % 10]],
      (x) => summarizer.summarize(x),
    ],
    [
      'rag',
      {
        ...options,
        query: i % 3 ? 'apple' : 'bee',
        collection,
        topK: i % 2 ? 2 : undefined,
        minScore: i % 7 ? 0.5 : undefined,
        system: i % 4 ? 'Extra' : undefined,
      },
      [i % 11 ? 'Grounded [1]' : null],
      (x) => rag.query(x),
    ],
  ]) {
    row = { op, input, responses, calls: [] }
    try {
      row.result = await run(input)
    } catch (e) {
      row.error = e.message
    }
    rows.push(row)
  }
}
process.stdout.write(JSON.stringify({ indexed, documents, rows }))
