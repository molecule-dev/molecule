import * as openai from '@molecule/api-ai-speech-openai'
import * as elevenlabs from '@molecule/api-ai-speech-elevenlabs'
const traces = {}
const audio = [0, 255, 1, 2, 3, 200, 129, 76]
const success = [200, audio]
async function decode(body) {
  if (!body) return null
  if (typeof body === 'string') return JSON.parse(body)
  body = await new Request('https://example.test', { method: 'POST', body }).formData()
  const fields = []
  for (const [key, value] of body) {
    if (typeof value === 'string') fields.push([key, value])
    else
      fields.push([
        key,
        value.name,
        value.type,
        Array.from(new Uint8Array(await value.arrayBuffer())),
      ])
  }
  return fields
}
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
      headers: { 'retry-after': '0', 'content-type': 'audio/test' },
    })
  }
  try {
    const p = vendor.createProvider(config)
    if (method === 'synthesizeStream') {
      const chunks = []
      for await (const chunk of p[method](arg)) chunks.push(...chunk)
      trace.result = chunks
    } else {
      const result = await p[method](arg)
      if (result.audio) result.audio = Array.from(result.audio)
      trace.result = result
    }
  } catch (e) {
    trace.error = e.message
  }
  const name = vendor === openai ? 'openai' : 'elevenlabs'
  ;(traces[name] ??= []).push(trace)
}
const transcript = {
  text: 'hello',
  duration: 1.2,
  language: 'en',
  segments: [{ id: 2, start: 0, end: 1, text: 'hello', extra: true }],
  words: [{ word: 'hello', start: 0.1, end: 0.8, unused: 1 }],
}
for (const method of ['transcribe', 'translate']) {
  await sample(openai, method, { audio }, [[200, transcript]])
  for (const responseFormat of ['srt', 'vtt', 'text', 'verbose_json', 'json']) {
    const response = responseFormat.includes('json') ? transcript : 'sample text'
    await sample(
      openai,
      method,
      {
        audio,
        filename: 'clip.wav',
        language: 'en',
        temperature: 0.2,
        prompt: 'sample',
        responseFormat,
        timestampGranularity: 'both',
      },
      [[200, response]],
      { defaultSTTModel: 'custom' },
    )
  }
}
for (const responseFormat of ['mp3', 'pcm', 'opus', 'wav', 'flac', 'aac', 'custom']) {
  await sample(
    openai,
    'synthesize',
    { input: 'example', responseFormat, instructions: 'slow' },
    [success],
    { defaultTTSModel: 'custom', defaultVoice: 'echo', defaultSpeed: 0.8 },
  )
}
await sample(elevenlabs, 'listVoices', {}, [
  [429, {}],
  [
    200,
    {
      voices: [
        {
          voice_id: 'a',
          name: 'A',
          category: 'test',
          preview_url: 'url',
          labels: { language: 'en' },
          extra: true,
        },
        { name: 'B', voice_id: 'b' },
      ],
    },
  ],
])
for (const outputFormat of [
  'mp3_44100_128',
  'pcm_16000',
  'ulaw_8000',
  'aac',
  'opus',
  'flac',
  'custom',
])
  await sample(
    elevenlabs,
    'synthesizeSpeech',
    {
      text: 'hello',
      outputFormat,
      voiceId: 'voice/with space',
      speed: 0.9,
      style: 0,
      stability: 0,
      useSpeakerBoost: false,
      languageCode: 'fr',
    },
    [success],
  )
await sample(elevenlabs, 'synthesizeStream', { text: 'stream' }, [[503, {}], success])
for (const vendor of [openai, elevenlabs]) {
  const method = vendor === openai ? 'synthesize' : 'synthesizeSpeech'
  const arg = vendor === openai ? { input: 'sample' } : { text: 'sample' }
  await sample(vendor, method, arg, [[429, {}], [503, {}], success])
  for (const error of [
    [401, { error: { message: 'open' }, detail: { message: 'eleven' } }],
    [422, 'invalid'],
    [429, {}],
    [503, 'x'.repeat(200)],
    [529, {}],
  ])
    await sample(vendor, method, arg, Array(4).fill(error))
}
console.log(JSON.stringify(traces))
