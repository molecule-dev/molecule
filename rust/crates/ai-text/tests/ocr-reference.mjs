import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider, systemPrompt, userPrompt } = await import(pathToFileURL(process.argv[2]))
const events = [
  [
    { type: 'text', content: '\ufeff```text\nRust OCR' },
    { type: 'text', content: '\nTeine rida\n```\ufeff' },
  ],
  [{ type: 'text', content: '\u0085Text\u0085' }],
  [
    { type: 'text', content: 'Incomplete result' },
    { type: 'error', message: 'synthetic private model diagnostic', errorKey: 'ai.error.fixture' },
  ],
]
const provider = createProvider({
  ai: {
    async *chat(request) {
      assert.equal('model' in request, false)
      assert.equal('temperature' in request, false)
      assert.equal(request.maxTokens, 1024)
      assert.equal(request.system, systemPrompt('Use the same line order.'))
      assert.deepEqual(request.messages, [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/png', data: 'cnVzdC1wbmc=' },
            { type: 'text', text: userPrompt('Estonian') },
          ],
        },
      ])
      yield* events.shift()
    },
  },
  model: '',
  language: 'Estonian',
  instructions: 'Use the same line order.',
})

const input = { mimeType: 'image/png', data: Buffer.from('rust-png') }
const results = [await provider.recognize(input), await provider.recognize(input)]
await assert.rejects(provider.recognize(input), (error) => {
  assert.equal(error.message, 'The OCR model returned an error')
  assert.equal(error.errorKey, 'ai.error.fixture')
  results.push({ errorKey: error.errorKey })
  return true
})
process.stdout.write(JSON.stringify(results))
