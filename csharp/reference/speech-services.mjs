import { createProvider as openai } from '@molecule/api-ai-speech-openai'
import { createProvider as elevenlabs } from '@molecule/api-ai-speech-elevenlabs'
const cases = []
const timer = globalThis.setTimeout
for (const eleven of [false, true])
  for (const op of eleven
    ? ['synthesizeSpeech', 'synthesizeStream', 'listVoices']
    : ['synthesize', 'transcribe', 'translate']) {
    const formats = eleven
      ? [
          'mp3_44100_128',
          'pcm_16000',
          'pcm_22050',
          'pcm_24000',
          'pcm_44100',
          'ulaw_8000',
          'opus',
          'aac',
          'flac',
          'other',
        ]
      : ['mp3', 'pcm', 'opus', 'wav', 'flac', 'aac', 'text', 'srt', 'vtt', 'verbose_json']
    const inputs = [
      {},
      ...formats.map((f, i) => ({
        input: eleven
          ? {
              outputFormat: f,
              model: 'other',
              voiceId: 'a/b ?é',
              languageCode: 'de',
              stability: 0,
              similarityBoost: 0.1,
              style: 0.2,
              speed: 1.05,
              useSpeakerBoost: false,
            }
          : {
              responseFormat: f,
              model: 'other',
              voice: 'voice',
              instructions: 'calm',
              speed: 0.9,
              filename: 'clip.wav',
              language: 'ja',
              prompt: 'hello',
              temperature: 0,
              timestampGranularity: ['word', 'segment', 'both', undefined][i % 4],
            },
      })),
    ]
    for (const status of [400, 429, 500, 503, 529])
      for (const fail of [true, false]) inputs.push({ status, fail })
    for (const [i, args] of inputs.entries()) {
      const input = { ...(eleven ? { text: 'fixture' } : { input: 'fixture' }), ...args.input }
      const config = {
        apiKey: 'fixture',
        ...(i % 2
          ? {
              baseUrl: 'https://speech.example.invalid',
              defaultTTSModel: 'speech',
              defaultSTTModel: 'listen',
              defaultVoice: 'v',
              defaultSpeed: 1.1,
              defaultModel: 'voices',
              defaultVoiceId: 'speaker',
              defaultStability: 0.2,
              defaultSimilarityBoost: 0.7,
            }
          : {}),
      }
      const provider = (eleven ? elevenlabs : openai)(config)
      const calls = [],
        delays = []
      const row = { op, input, config, eleven, calls, delays }
      globalThis.setTimeout = (fn, ms) => {
        delays.push(ms)
        queueMicrotask(fn)
      }
      globalThis.fetch = async (url, init) => {
        let body = null
        if (typeof init.body === 'string') body = JSON.parse(init.body)
        else if (init.body) {
          body = []
          for (const [key, value] of (await new Request(url, init).formData()).entries())
            body.push([
              key,
              typeof value === 'string'
                ? value
                : {
                    name: value.name,
                    type: value.type,
                    data: Buffer.from(await value.arrayBuffer()).toString('base64'),
                  },
            ])
        }
        const status = args.status && (args.fail || calls.length === 0) ? args.status : 200
        const reply =
          status !== 200
            ? i % 2
              ? 'short error'
              : JSON.stringify({
                  error: { message: 'failure' },
                  detail: { message: 'unavailable' },
                })
            : op === 'listVoices'
              ? JSON.stringify({
                  voices: [
                    {
                      voice_id: 'one',
                      name: 'A',
                      labels: { language: 'en' },
                      category: 'test',
                      preview_url: 'https://example.invalid/a',
                    },
                    { voice_id: 'two', name: 'B', extra: true },
                  ],
                })
              : op.startsWith('synthesize')
                ? 'sample'
                : JSON.stringify({
                    text: 'text',
                    duration: 2,
                    language: 'en',
                    segments: [{ id: 1, start: 0, end: 2, text: 'segment', other: 1 }],
                    words: [{ word: 'word', start: 0, end: 1, other: 2 }],
                  })
        const headers = {
          'content-type': 'audio/example',
          ...(i % 3 === 0 ? { 'retry-after': '90' } : i % 3 === 1 ? { 'retry-after': '2' } : {}),
        }
        calls.push({
          request: { url, method: init.method, headers: init.headers, body },
          reply,
          status,
          headers,
        })
        return new Response(reply, { status, headers })
      }
      try {
        if (op === 'synthesizeStream') {
          const chunks = []
          for await (const chunk of provider.synthesizeStream(input)) chunks.push(chunk)
          row.result = Buffer.concat(chunks).toString('base64')
        } else {
          row.result = await provider[op]({ ...input, audio: Uint8Array.of(1, 2, 3) })
          if (row.result.audio) row.result.audio = Buffer.from(row.result.audio).toString('base64')
        }
      } catch (e) {
        row.error = e.message
      }
      globalThis.setTimeout = timer
      cases.push(row)
    }
  }
console.log(JSON.stringify(cases))
