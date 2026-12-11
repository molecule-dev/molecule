import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider, aiSpeechElevenlabsSecretDefinitions } = await import(
  pathToFileURL(process.argv[2])
)
const provider = createProvider({ apiKey: 'rust-speech-fixture', baseUrl: process.argv[3] })
const formats = [
  null,
  'mp3_44100_192',
  'mp3_22050_32',
  'pcm_16000',
  'pcm_22050',
  'pcm_24000',
  'pcm_44100',
  'ulaw_8000',
  'opus',
  'aac',
  'flac',
  'pcm_rust_unknown',
]
const speech = []
for (const outputFormat of formats) {
  const result = await provider.synthesizeSpeech({
    text: 'rust full speech fixture',
    voiceId: '',
    outputFormat: outputFormat ?? undefined,
  })
  speech.push({ contentType: result.contentType, audio: Array.from(result.audio) })
}

const stream = []
for await (const chunk of provider.synthesizeStream({
  text: 'rust streaming fixture',
  voiceId: 'rust-voice/a',
  model: 'rust-model',
  outputFormat: 'pcm_16000',
  stability: 0.2,
  similarityBoost: 0.4,
  style: 0.1,
  useSpeakerBoost: false,
  speed: 1.05,
  languageCode: 'en',
}))
  stream.push(...chunk)

await assert.rejects(provider.synthesizeSpeech({ text: 'rust refused', voiceId: '' }))
const voices = await provider.listVoices()
process.stdout.write(
  JSON.stringify({
    name: provider.name,
    speech,
    stream,
    voices,
    secrets: aiSpeechElevenlabsSecretDefinitions,
  }),
)
