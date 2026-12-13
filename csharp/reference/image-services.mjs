import { createProvider as openai } from '@molecule/api-ai-image-generation-openai'
import { createProvider as stability } from '@molecule/api-ai-image-generation-stability'
const cases = []
const timer = globalThis.setTimeout
for (const stable of [true, false]) {
  for (const op of stable ? ['generate', 'imageToImage', 'upscale'] : ['generate', 'edit']) {
    const inputs = []
    for (const model of stable
      ? [undefined, 'sd3.5-large-turbo', 'core', 'ultra', 'custom']
      : [undefined, 'gpt-image-1.5', 'dall-e-3', 'dall-e-2', 'custom'])
      for (const [width, height, size] of [
        [undefined, undefined, undefined],
        [640, 480, '640x480'],
        [900, 1200, '900x1200'],
        [800, 800, 'auto'],
        [1920, 1080, 'unknown'],
        [undefined, 900, '1024x1536'],
      ]) {
        inputs.push({
          input: {
            model,
            width,
            height,
            size,
            ...(height
              ? {
                  seed: 0,
                  negativePrompt: 'extra',
                  mask: 'AQID',
                  quality: 'high',
                  n: 2,
                  count: 2,
                  steps: 24,
                  guidanceScale: 3.5,
                  strength: 0.45,
                  stylePreset: 'natural',
                  responseFormat: 'base64',
                  outputFormat: 'jpeg',
                }
              : {}),
            ...(width === 800 ? { aspectRatio: '4:5' } : {}),
          },
        })
      }
    for (const status of [400, 429, 500, 502, 503, 504, 529])
      for (const fail of [true, false]) inputs.push({ status, fail, input: {} })
    for (const [i, args] of inputs.entries()) {
      const input = { prompt: 'trees', image: 'AQIDBA==', ...args.input }
      const config = {
        apiKey: 'fixture',
        ...(i % 2
          ? {
              baseUrl: 'https://images.example.invalid',
              defaultQuality: 'medium',
              defaultSize: '512x512',
            }
          : {}),
      }
      const provider = (stable ? stability : openai)(config)
      const calls = [],
        delays = []
      const row = { stable, config, op, input, calls, delays }
      globalThis.setTimeout = (fn, ms) => {
        delays.push(ms)
        queueMicrotask(fn)
      }
      globalThis.fetch = async (url, init) => {
        let body
        if (typeof init.body === 'string') body = JSON.parse(init.body)
        else {
          body = {}
          const encoded = new Request(url, init)
          const sent = await encoded.formData()
          for (const [key, value] of sent.entries())
            body[key] =
              typeof value === 'string'
                ? value
                : {
                    name: value.name,
                    type: value.type,
                    data: Buffer.from(await value.arrayBuffer()).toString('base64'),
                  }
        }
        const status = args.status && (args.fail || calls.length === 0) ? args.status : 200
        const binary = stable && i % 3 === 0 && status === 200
        const reply = binary
          ? 'hello'
          : status !== 200
            ? i % 3 === 0
              ? 'invalid'
              : JSON.stringify({ name: 'invalid', error: { message: 'unavailable' } })
            : stable
              ? JSON.stringify({ image: 'YWJjZA==', seed: 123 })
              : JSON.stringify({
                  data: [
                    { url: 'https://example.invalid/a', revised_prompt: 'new' },
                    { b64_json: 'YQ==' },
                    { url: '', b64_json: '' },
                  ],
                })
        const headers = {
          'content-type': binary ? 'image/png' : 'application/json',
          ...(binary ? { 'x-seed': '432' } : {}),
          ...(i % 3 === 0 ? { 'retry-after': '75' } : i % 3 === 1 ? { 'retry-after': '2' } : {}),
        }
        calls.push({
          request: { url, method: init.method, headers: init.headers, body },
          reply,
          status,
          headers,
        })
        return new Response(reply, { status, statusText: 'fixture', headers })
      }
      try {
        row.result = await provider[op](input)
        for (const image of row.result.images)
          if (image.data) image.data = image.data.toString('base64')
      } catch (e) {
        row.error = e.message
      }
      globalThis.setTimeout = timer
      cases.push(row)
    }
  }
}
console.log(JSON.stringify(cases))
