import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [glue, wasm, weights] = process.argv.slice(1)
const capacity = 1 << 20
const rate = 16_000
const silence = () => {}

async function transcribe() {
  const data = []
  for await (const chunk of process.stdin) data.push(chunk)
  const request = Buffer.concat(data)
  const headerEnd = request.indexOf(10)
  if (headerEnd < 0) throw new Error('missing transcription options')
  const options = JSON.parse(request.subarray(0, headerEnd).toString('utf8'))
  const pcm = request.subarray(headerEnd + 1)
  if (pcm.length % 4 !== 0) throw new Error('invalid PCM bytes')
  const [{ default: load }, wasmBinary, model] = await Promise.all([
    import(pathToFileURL(glue).href),
    readFile(wasm),
    readFile(weights),
  ])
  const engine = await load({ wasmBinary, print: silence, printErr: silence })
  const modelAddress = engine._malloc(model.length)
  const output = engine._malloc(capacity)
  const input = engine._malloc(rate * 30 * 4)
  if (!modelAddress || !output || !input) throw new Error('Whistle allocation failed')
  engine.HEAPU8.set(model, modelAddress)
  if (
    engine._needle_load(modelAddress, BigInt(model.length)) < 0 ||
    !(engine._needle_models() & 2)
  ) {
    throw new Error('Whistle model initialization failed')
  }
  const windows = []
  for (let offset = 0; offset < pcm.length; offset += rate * 30 * 4) {
    const samples = Math.min(pcm.length - offset, rate * 30 * 4) / 4
    const floats = new Float32Array(engine.HEAPU8.buffer, input, samples)
    for (let index = 0; index < samples; index++) {
      floats[index] = pcm.readFloatLE(offset + index * 4)
    }
    const status = engine.ccall(
      'needle_transcribe',
      'number',
      ['number', 'number', 'string', 'string', 'number', 'number', 'number'],
      [input, samples, options.language, options.keywords, options.words ? 1 : 0, output, capacity],
    )
    if (status < 0) throw new Error('Whistle transcription failed')
    windows.push(JSON.parse(engine.UTF8ToString(output)))
  }
  process.stdout.write(JSON.stringify(windows))
}

transcribe().catch(() => {
  process.exitCode = 1
})
