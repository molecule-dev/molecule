import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const {
  createProvider,
  DEFAULT_MODEL,
  MINIMAX_IMAGE_MODELS,
  MINIMAX_IMAGE_MAX_REFERENCE_IMAGES,
  aiImageGenerationMinimaxSecretDefinitions,
} = await import(pathToFileURL(process.argv[2]))
assert.equal(DEFAULT_MODEL, 'MiniMax-H3-Image')
assert.deepEqual(MINIMAX_IMAGE_MODELS, ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'])
assert.equal(MINIMAX_IMAGE_MAX_REFERENCE_IMAGES, 16)
const provider = createProvider({
  apiKey: 'rust-minimax-image-fixture',
  baseUrl: process.argv[3],
  disablePromptEnhanced: true,
  timeoutMs: 3000,
})
assert.equal(provider.name, 'minimax')
assert.equal(provider.upscale, undefined)
assert.equal(provider.imageToImage, undefined)

const generated = await provider.generate({
  prompt: 'rust-partial-images',
  model: MINIMAX_IMAGE_MODELS[1],
  n: 2,
  size: 'auto',
  quality: 'low',
  style: 'creative',
  responseFormat: 'base64',
})
const edit = {
  image: Buffer.from([0xff, 0xd8, 0xff, 0]),
  images: ['https://images.example.test/rust-reference.jpg', 'mm_file://rust-reference'],
  prompt: 'rust-edit',
  size: ' 1200x700 ',
}
const edited = await provider.edit(edit)
await assert.rejects(provider.edit({ ...edit, mask: edit.image }), { status: 400 })
await assert.rejects(provider.edit({ ...edit, images: Array(16).fill(edit.image) }), {
  status: 400,
})
await assert.rejects(provider.generate({ prompt: 'rust-invalid-count', n: 11 }), { status: 400 })
const failures = []
for (const [prompt, status, code] of [
  ['rust-all-failed', 502, '101'],
  ['rust-no-retry', 429, undefined],
  ['rust-error-category', 400, 'invalid_request_error'],
  ['rust-invalid-reply', 502, undefined],
]) {
  await assert.rejects(provider.generate({ prompt }), (error) => {
    assert.equal(error.name, 'MinimaxImageError')
    assert.equal(error.status, status)
    assert.equal(error.code, code)
    failures.push({ status: error.status, code: error.code ?? null })
    return true
  })
}
process.stdout.write(
  JSON.stringify({
    generated,
    edited,
    failures,
    secrets: aiImageGenerationMinimaxSecretDefinitions,
  }),
)
