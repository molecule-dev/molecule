import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(process.argv[2])
const { createProvider, provider: defaultProvider, systemPrompt, userPrompt } = await import(entry)
const { setProvider } = await import(new URL('../../api-ai/dist/index.js', entry))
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
      assert.equal(request.stream !== false, true)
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

assert.equal(defaultProvider.name, 'llm')
let expectedRequest
function vision(name, answer) {
  return {
    name,
    async *chat(request) {
      assert.equal(request.stream !== false, true)
      const { model, temperature, maxTokens } = request
      assert.deepEqual({ model, temperature, maxTokens }, expectedRequest.options)
      const [{ content }] = request.messages
      const [image, instruction] = content
      assert.equal(image.type, 'image')
      assert.equal(image.mediaType, 'image/png')
      assert.ok(Buffer.from(image.data, 'base64').equals(expectedRequest.input))
      assert.equal(instruction.text, userPrompt(expectedRequest.language))
      if (answer) yield { type: 'text', content: answer }
    },
  }
}

await assert.rejects(defaultProvider.recognize(input))
setProvider('rust-first-vision', vision('rust-first-vision', 'rust-default'))
const medium = Buffer.alloc(16_385, 0x52)
expectedRequest = {
  input: medium,
  options: { model: undefined, temperature: undefined, maxTokens: 8193 },
}
const defaultResult = await defaultProvider.recognize({ mimeType: 'image/png', data: medium })

setProvider('rust-second-vision', vision('rust-second-vision', 'rust-other'))
await assert.rejects(defaultProvider.recognize(input))
setProvider(vision('rust-empty-vision', ''))
const large = Buffer.alloc(66_001, 0x52)
expectedRequest = {
  input: large,
  options: { model: undefined, temperature: undefined, maxTokens: 32_000 },
}
const emptyResult = await defaultProvider.recognize({ mimeType: 'image/png', data: large })

const explicit = createProvider({
  ai: vision('rust-explicit-vision', 'rust-explicit'),
  model: 'rust-vision-model',
  temperature: 0,
  maxOutputTokens: 2048,
  language: 'rust-default-language',
})
const image = Buffer.from('!rust-png!').subarray(1, -1)
expectedRequest = {
  input: image,
  language: 'Estonian',
  options: { model: 'rust-vision-model', temperature: 0, maxTokens: 2048 },
}
const explicitResult = await explicit.recognize(
  { mimeType: 'image/png', data: image },
  { language: 'Estonian' },
)
const prompts = {
  system: [systemPrompt(), systemPrompt('Rust fixture instructions'), systemPrompt('')],
  user: [userPrompt(), userPrompt('Estonian'), userPrompt('')],
}
process.stdout.write(
  JSON.stringify({ results, defaultResult, emptyResult, explicitResult, prompts }),
)
