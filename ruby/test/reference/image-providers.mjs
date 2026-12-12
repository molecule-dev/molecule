import * as minimax from '@molecule/api-ai-image-generation-minimax'
import * as openai from '@molecule/api-ai-image-generation-openai'
import * as stability from '@molecule/api-ai-image-generation-stability'
import { decode } from './media-form.mjs'
const traces = {}
const image = 'AP8BAgPIgUw='
const stable = [200, { image, seed: 13 }]
const good = [
  200,
  { data: [{ url: 'https://example.test/image', revised_prompt: 'new' }, { b64_json: image }, {}] },
]
async function sample(vendor, method, arg, replies, options = {}) {
  const config = { baseUrl: 'https://example.test', apiKey: 'fixture', ...options }
  const calls = []
  const trace = { config, method, arg, replies, calls }
  globalThis.fetch = async (url, init) => {
    const [status, data] = replies[calls.length]
    calls.push([
      url,
      init.method,
      Object.fromEntries(new Headers(init.headers)),
      await decode(init.body),
    ])
    const body = Array.isArray(data)
      ? new Uint8Array(data)
      : typeof data === 'string'
        ? data
        : JSON.stringify(data)
    return new Response(body, {
      status,
      statusText: 'test',
      headers: {
        'retry-after': '0',
        'x-seed': '23',
        'content-type': Array.isArray(data) ? 'image/png' : 'application/json',
      },
    })
  }
  try {
    const result = await vendor.createProvider(config)[method](arg)
    for (const item of result.images) if (item.data) item.data = Array.from(item.data)
    trace.result = result
  } catch (e) {
    trace.error = e.message
    if (vendor === minimax) {
      trace.status = e.status
      trace.code = e.code
    }
  }
  const name = vendor === openai ? 'openai' : vendor === minimax ? 'minimax' : 'stability'
  ;(traces[name] ??= []).push(trace)
}
const prompt = 'sample'
for (const model of ['gpt-image-1', 'dall-e-3', 'dall-e-2'])
  for (const size of ['1024x1024', 'auto', 'bad', '640x480', '480x640', '128x128']) {
    await sample(
      openai,
      'generate',
      { prompt, model, size, n: 2, responseFormat: 'base64' },
      [good],
      { defaultQuality: 'high' },
    )
  }
await sample(openai, 'generate', { prompt }, [[429, {}], [529, {}], [503, {}], good])
await sample(openai, 'edit', { image, prompt }, [good])
await sample(openai, 'edit', { image, prompt, mask: image, n: 2, size: '512x512' }, [good])
for (const model of ['sd3.5-large', 'core', 'ultra', 'unknown']) {
  for (const width of [400, 1024, 1800]) {
    await sample(
      stability,
      'generate',
      {
        prompt,
        model,
        width,
        height: 960,
        seed: 0,
        count: 2,
        steps: 8,
        guidanceScale: 4,
        negativePrompt: 'other',
        stylePreset: 'art',
      },
      [stable, [200, [0, 255, 1, 2]]],
    )
  }
  await sample(
    stability,
    'imageToImage',
    { prompt, model, image, negativePrompt: 'negative', strength: 0, seed: 10, count: 2 },
    [stable, stable],
  )
}
await sample(stability, 'generate', { prompt, aspectRatio: '4:5', outputFormat: 'jpeg' }, [
  [429, {}],
  [502, {}],
  [500, {}],
  stable,
])
await sample(
  stability,
  'upscale',
  { image, width: 300, height: 500, prompt, outputFormat: 'webp' },
  [stable],
)
await sample(stability, 'generate', { prompt }, [[200, {}]])
await sample(stability, 'generate', { prompt }, [], { apiKey: '' })
for (const vendor of [openai, stability]) {
  for (const error of [
    [401, { error: { message: 'open' }, name: 'invalid' }],
    [422, 'invalid'],
    [429, { message: 'busy' }],
    [503, 'x'.repeat(200)],
    [529, {}],
  ])
    await sample(vendor, 'generate', { prompt }, Array(4).fill(error))
}

await sample(minimax, 'generate', { prompt }, [good])
await sample(
  minimax,
  'generate',
  {
    prompt,
    n: 10,
    size: ' 128x256 ',
    responseFormat: 'base64',
    model: 'MiniMax-H3-Image-Highspeed',
  },
  [good],
  { baseUrl: 'https://example.test/v1/', disablePromptEnhanced: true },
)
await sample(minimax, 'generate', { prompt }, [], { apiKey: '' })
for (const invalid of [
  { model: 'no' },
  { n: 0 },
  { n: 1.5 },
  { n: 11 },
  { size: '512' },
  { size: 'width' },
])
  await sample(minimax, 'generate', { prompt, ...invalid }, [])
for (const item of [
  {
    images: [
      'mm_file:id',
      'https://example.test/path',
      'data:image/png;base64,QQ==',
      '/9j/',
      'UklGRgAAAABXRUJQ',
    ],
  },
  { mask: image },
  { images: Array(15).fill(image) },
  { images: Array(16).fill(image) },
])
  await sample(minimax, 'edit', { image, prompt, ...item, size: 'auto' }, [good])
for (const error of [
  [200, { data: [] }],
  [200, { data: [{ error: { code: 45, message: 'unknown' } }, { error: {} }] }],
  [200, { data: [{ url: 'url' }, { error: { code: 5, message: 'issue' } }] }],
  [400, { error: { message: 'invalid', type: 'TYPE' } }],
  [503, 'limited'],
  [429, { error: { code: 7 } }],
])
  await sample(minimax, 'generate', { prompt }, [error])
console.log(JSON.stringify(traces))
