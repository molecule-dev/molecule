import { createProvider as openai } from '@molecule/api-ai-speech-openai'
import { createProvider as eleven } from '@molecule/api-ai-speech-elevenlabs'
const rows = []
const sample = Uint8Array.of(0, 255, 1, 2)
const transcript = {
  text: 'Hi',
  language: 'en',
  duration: 1.5,
  segments: [{ id: 1, start: 0, end: 1, text: 'Hi', unknown: 1 }],
  words: [{ word: 'Hi', start: 0, end: 1, extra: true }],
}
const voices = {
  voices: [
    {
      voice_id: 'a',
      name: 'A',
      category: 'custom',
      labels: { lang: 'fr' },
      preview_url: 'preview',
      other: 'omit',
    },
    { voice_id: 'b', name: 'B' },
  ],
}
async function run(kind, op, p = {}, config = {}, sequence = [200], error) {
  const calls = []
  const provider = (kind === 'openai' ? openai : eleven)({
    apiKey: 'fixture',
    baseUrl: 'https://fixture.invalid',
    ...config,
  })
  const row = { kind, op, p, config, calls }
  globalThis.fetch = async (url, req) => {
    const code = sequence[Math.min(calls.length, sequence.length - 1)]
    const data = {}
    if (req.body instanceof FormData) {
      for (const [k, v] of await new Request(url, req).formData()) {
        if (k === 'timestamp_granularities[]') (data.timestamp_granularities ??= []).push(v)
        else
          data[k] =
            typeof v === 'string' ? v : [v.name, v.type, [...new Uint8Array(await v.arrayBuffer())]]
      }
    } else if (req.body) Object.assign(data, JSON.parse(req.body))
    const body =
      code !== 200
        ? (error ?? 'error')
        : op === 'listVoices'
          ? JSON.stringify(voices)
          : p.audio
            ? ['srt', 'vtt', 'text'].includes(p.responseFormat)
              ? 'plain'
              : JSON.stringify(transcript)
            : sample
    calls.push({ url, method: req.method, headers: req.headers, data, code, body })
    return new Response(body, {
      status: code,
      headers: { 'retry-after': '0', 'content-type': 'audio/test' },
    })
  }
  try {
    const result = await provider[op](p)
    if (op === 'synthesizeStream') {
      row.value = []
      for await (const chunk of result) row.value.push(...chunk)
    } else row.value = result
  } catch (e) {
    row.error = e.message
  }
  rows.push(row)
}
for (const responseFormat of [undefined, 'wav', 'aac', 'pcm', 'flac', 'opus', 'unknown'])
  await run('openai', 'synthesize', { input: 'Hi', responseFormat })
await run(
  'openai',
  'synthesize',
  { input: 'a', instructions: 'calm', speed: 0.75, voice: 'fixture', model: 'other' },
  {},
  [429, 503, 529, 200],
)
for (const op of ['transcribe', 'translate']) {
  for (const responseFormat of [undefined, 'text', 'srt', 'vtt', 'json'])
    await run('openai', op, {
      audio: sample,
      responseFormat,
      filename: 'test.wav',
      prompt: 'hello',
      temperature: 0,
      language: 'fr',
      timestampGranularity: 'both',
    })
  await run('openai', op, { audio: sample }, { defaultSTTModel: 'other' })
}
for (const outputFormat of [undefined, 'pcm_22050', 'ulaw_8000', 'aac', 'opus', 'flac', 'other'])
  await run('elevenlabs', 'synthesizeSpeech', { text: 'Hi', outputFormat })
await run('elevenlabs', 'synthesizeStream', {
  text: 'Hi',
  voiceId: 'a/b',
  similarityBoost: 0,
  stability: 1,
  speed: 1,
  style: 0,
  useSpeakerBoost: false,
  languageCode: 'de',
})
await run('elevenlabs', 'listVoices', {}, {}, [429, 503, 200])
for (const kind of ['openai', 'elevenlabs']) {
  const op = kind === 'openai' ? 'synthesize' : 'synthesizeSpeech'
  for (const [status, error] of [
    [400, 'bad request'],
    [401, '{"detail":{"message":"denied"},"error":{"message":"denied"}}'],
    [503, '{}'],
    [429, 'a'.repeat(210)],
    [529, 'busy'],
  ])
    await run(kind, op, { text: 'Hi', input: 'Hi' }, {}, [status], error)
}
console.log(JSON.stringify(rows, (_, v) => (v instanceof Uint8Array ? [...v] : v)))
