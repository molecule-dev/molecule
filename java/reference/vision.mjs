import { setProvider } from '@molecule/api-ai'
import { createProvider as createDecision } from '@molecule/api-ai-decisions-llm'
import { createProvider as createOcr } from '@molecule/api-ocr-llm'
let row
setProvider('fixture', {
  name: 'fixture',
  async *chat(params) {
    row.request = params
    if (row.text === null) {
      yield { type: 'error', message: 'fixture error' }
      return
    }
    yield { type: 'text', content: row.text.slice(0, 5) }
    yield { type: 'text', content: row.text.slice(5) }
    yield { type: 'done', usage: { inputTokens: 11, outputTokens: 4 } }
  },
})
const rows = []
for (let i = 0; i < 224; i++) {
  const option = ['a', 'b', 'c']
  const q = {
    label: {
      type: 'choice',
      instructions: 'Choose',
      criteria: { a: 'First', b: 'Second', c: 'Third' },
    },
    rating: { type: 'score', instructions: 'Quality', criteria: option },
    flag: {
      type: 'yesNo',
      instructions: 'Present',
      criteria: i % 3 ? { yes: 'Shown', no: 'Missing' } : undefined,
    },
  }
  const input = {
    state: i % 19 ? (i % 3 ? 'Hello' : { n: i, yes: true }) : null,
    questions: i % 17 ? q : {},
    images: i % 2 ? [{ mimeType: 'image/png', data: 'aGVsbG8=' }] : [],
    minConfidence: i % 4 ? 0.68 : undefined,
    model: i % 3 ? 'demo' : undefined,
  }
  const config = {
    aiProvider: i % 11 === 1 ? 'missing' : i % 3 ? 'fixture' : undefined,
    model: 'fallback',
    temperature: i % 4 ? 0.25 : undefined,
  }
  const val = [0, 0.3, 1.3, -1, '0.5', 'x', true, null][i % 8]
  const answer = {
    label: { probabilities: { a: val, b: 0.6, c: i % 4 ? 1 : 0 } },
    rating: { probabilities: i % 7 ? [0.3, 0.1, val] : [] },
    flag: i % 5 ? { probability: val } : {},
  }
  row = {
    op: 'decision',
    input,
    config,
    text:
      i % 13 === 1
        ? 'broken'
        : i % 13 === 2
          ? null
          : i % 13 === 3
            ? '{}'
            : '```json\n' + JSON.stringify(answer) + '\n```',
  }
  try {
    row.value = await createDecision(config).decide(input)
  } catch (e) {
    row.error = e.message
  }
  rows.push(row)
  const options = { language: i % 2 ? 'de' : undefined }
  const setup = {
    model: i % 2 ? 'demo' : undefined,
    temperature: i % 4 ? 0.2 : undefined,
    language: 'en',
    instructions: i % 5 ? 'Read labels' : undefined,
    maxOutputTokens: i % 3 ? 1500 : undefined,
  }
  const bytes = Buffer.alloc(i === 0 ? 65000 : i === 3 ? 2201 : 7, i)
  row = {
    op: 'ocr',
    options,
    config: setup,
    data: bytes.toString('base64'),
    text: ['abc', '```text\none\ntwo\n```', '  ```\nxyz\n```  ', '```foo```', null, '', 'one\ntwo'][
      i % 7
    ],
  }
  try {
    row.value = await createOcr(setup).recognize({ data: bytes, mimeType: 'image/png' }, options)
  } catch (e) {
    row.error = e.message
  }
  rows.push(row)
}
process.stdout.write(JSON.stringify(rows))
