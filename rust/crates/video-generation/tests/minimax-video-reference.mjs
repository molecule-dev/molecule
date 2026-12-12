import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
const {
  createProvider,
  provider,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_DURATION_SECONDS,
  DEFAULT_RESOLUTION,
  DEFAULT_RATIO,
  DEFAULT_TIMEOUT_MS,
  MINIMAX_VIDEO_MODELS,
  MINIMAX_VIDEO_RESOLUTIONS,
  MINIMAX_VIDEO_RATIOS,
  aiVideoGenerationMinimaxSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MINIMAX_API_KEY = 'rust-minimax-video-fixture'
process.env.MINIMAX_BASE_URL = baseUrl
const max = createProvider({ defaultModel: 'MiniMax-H3-Max', promptExpansionMode: 'quality' })
const jobs = [
  await provider.generate({ prompt: 'rust-text' }),
  await provider.generate({
    prompt: 'rust-portrait',
    resolution: '1440x2560',
    durationSeconds: 14.9,
    seed: 10,
    generateAudio: false,
  }),
  await max.generate({
    prompt: 'rust-image',
    image: Buffer.from([0xff, 0xd8, 0xff, 0]),
    width: 640,
    height: 480,
    durationSeconds: 5.6,
  }),
  await provider.generate({
    prompt: 'rust-public-frame',
    model: 'MiniMax-H3-Highspeed',
    image: 'https://example.invalid/rust-input.png',
  }),
]
const status = []
for (const id of [jobs[0].id, 'rust/pending', 'rust/running', 'rust/failed', 'rust/epoch']) {
  status.push(await provider.getStatus(id))
}
const failures = []
for (const call of [
  () => provider.generate({ prompt: 'rust-no-retry' }),
  () => provider.generate({ prompt: 'rust-no-id' }),
  () => provider.generate({ prompt: 'rust-invalid', model: 'rust-no-such-model' }),
  () => provider.generate({ prompt: 'rust-invalid', resolution: '640x480' }),
  () => provider.generate({ prompt: 'rust-invalid', resolution: '+640x480' }),
  () => provider.generate({ prompt: 'rust-invalid', durationSeconds: 3.4 }),
  () => provider.getStatus('rust/no-output'),
]) {
  await assert.rejects(call, (error) => {
    failures.push([error.status, error.code ?? null])
    return true
  })
}

process.stdout.write(
  JSON.stringify({
    setup: {
      name: provider.name,
      base: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      duration: DEFAULT_DURATION_SECONDS,
      resolution: DEFAULT_RESOLUTION,
      ratio: DEFAULT_RATIO,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      models: MINIMAX_VIDEO_MODELS,
      resolutions: MINIMAX_VIDEO_RESOLUTIONS,
      ratios: MINIMAX_VIDEO_RATIOS,
      keys: aiVideoGenerationMinimaxSecretDefinitions,
      supportsUpscale: typeof provider.upscale === 'function',
    },
    jobs,
    status,
    failures,
  }),
)
