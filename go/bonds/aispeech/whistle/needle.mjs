import { createInterface } from 'node:readline'

import { loadWhistleEngine } from '@molecule/api-ai-speech-whistle'

const source = {
  jsUrl: '',
  wasmUrl: '',
  weightsUrl: '',
  enginePath: process.env.NEEDLE_ENGINE_PATH,
  wasmPath: process.env.NEEDLE_WASM_PATH,
  weightsPath: process.env.NEEDLE_WHISTLE_WEIGHTS,
}

const limits = { samples: 30 * 16000, keywords: 32 << 10 }
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of input) {
  let output = { ok: false }
  try {
    const request = JSON.parse(line)
    const engine = await loadWhistleEngine(source)
    let result
    if (request.operation === 'stop') {
      result = engine.streamStop()
    } else {
      const { Language, Keywords, WordTimestamps } = request.options
      const bytes = Buffer.from(request.pcm, 'base64')
      if (
        bytes.length === 0 ||
        bytes.length % 4 !== 0 ||
        bytes.length > 4 * limits.samples ||
        Buffer.byteLength(Keywords) > limits.keywords
      ) {
        throw new Error('invalid local PCM request')
      }
      const samples = new Float32Array(bytes.length / 4)
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readFloatLE(4 * i)
      const options = { language: Language || null, keywords: Keywords || null }
      if (request.operation === 'process') result = engine.streamProcess(samples, options)
      if (request.operation === 'transcribe') {
        result = engine.transcribe(samples, { ...options, wordTimestamps: WordTimestamps })
      }
    }
    if (result) output = { ...result, ok: true }
  } catch {
    // Keep loader diagnostics, local paths and audio inside the worker.
  }
  process.stdout.write(`${JSON.stringify(output)}\n`)
}
