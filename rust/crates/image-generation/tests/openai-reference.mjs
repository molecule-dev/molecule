import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, baseUrl] = process.argv.slice(2)
assert.equal(new URL(baseUrl).hostname, '127.0.0.1')
const { createProvider, aiImageGenerationOpenaiSecretDefinitions } = await import(
  pathToFileURL(entry)
)
const provider = createProvider({ baseUrl, apiKey: 'rust-image-fixture' })
const configured = createProvider({
  baseUrl,
  apiKey: 'rust-image-fixture',
  defaultModel: 'dall-e-3-custom',
  defaultSize: 'auto',
  defaultQuality: 'hd',
})
const blankQuality = createProvider({ baseUrl, apiKey: 'rust-image-fixture', defaultQuality: '' })
const gateway = createProvider({ baseUrl })
const png = Buffer.from('89504e470d0a1a0a', 'hex')

const results = [
  await provider.generate({ prompt: 'rust-default' }),
  await provider.generate({
    prompt: 'rust-gpt',
    model: 'gpt-image-1-mini',
    size: ' 91.5 x 200 ',
    n: 2,
    quality: 'low',
    style: 'vivid',
    responseFormat: 'url',
  }),
  await provider.generate({ prompt: 'rust-gpt-auto', size: 'auto', responseFormat: 'base64' }),
  await configured.generate({ prompt: 'rust-configured', quality: '' }),
  await configured.generate({
    prompt: 'rust-classic',
    size: '1920x1080',
    responseFormat: 'base64',
  }),
  await blankQuality.generate({ prompt: 'rust-other', model: 'custom-image', size: '768x512' }),
  await provider.edit({
    prompt: 'rust-edit-all',
    image: png,
    mask: png.toString('base64url'),
    n: 2,
    size: '1024x1024',
  }),
  await provider.edit({ prompt: 'rust-edit-default', image: png.toString('base64') }),
  await gateway.generate({ prompt: 'rust-keyless' }),
  await provider.generate({ prompt: 'rust-retry-all' }),
]

const errors = []
for (const [prompt, detail] of [
  ['rust-bad-key', 'rust-redact-vendor-message'],
  ['rust-server-error', 'rust-redact-raw-message'],
  ['rust-rate-limited', 'HTTP 429'],
]) {
  await assert.rejects(provider.generate({ prompt }), (error) => {
    assert.equal(error.message, `OpenAI Images API error: ${detail}`)
    errors.push(prompt)
    return true
  })
}
await assert.rejects(provider.generate({ prompt: 'rust-malformed' }), SyntaxError)
errors.push('rust-malformed')

process.stdout.write(
  JSON.stringify({
    results,
    errors,
    name: provider.name,
    methods: ['generate', 'edit', 'generateDetailed', 'transform', 'upscale'].filter(
      (method) => typeof provider[method] === 'function',
    ),
    secrets: aiImageGenerationOpenaiSecretDefinitions,
  }),
)
