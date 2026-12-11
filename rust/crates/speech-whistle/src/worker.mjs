import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const [glue, wasm, weights, mode] = process.argv.slice(1)
const capacity = 1 << 20
const samplesPerWindow = 16_000 * 30
const silence = () => {}

async function loadFactory(gluePath) {
  try {
    const imported = await import(pathToFileURL(gluePath).href)
    if (typeof imported?.default === 'function') return imported.default
  } catch {
    // Fall back to evaluating classic Emscripten glue (non-ESM `var createNeedle = ...`).
  }
  const source = await readFile(gluePath, 'utf8')
  const stubRequire = () => undefined
  const evaluate = new Function(
    'require',
    '__dirname',
    '__filename',
    `${source};return createNeedle`,
  )
  const factory = evaluate(stubRequire, '/whistle-shim', '/whistle-shim/needle.js')
  if (typeof factory !== 'function') throw new Error('Whistle glue did not return createNeedle')
  return factory
}

async function loadEngine() {
  const [load, wasmBinary, model] = await Promise.all([
    loadFactory(glue),
    readFile(wasm),
    readFile(weights),
  ])
  const engine = await load({ wasmBinary, print: silence, printErr: silence })
  const modelAddress = engine._malloc(model.length)
  const output = engine._malloc(capacity)
  const input = engine._malloc(samplesPerWindow * 4)
  if (!modelAddress || !output || !input) throw new Error('Whistle allocation failed')
  engine.HEAPU8.set(model, modelAddress)
  if (
    engine._needle_load(modelAddress, BigInt(model.length)) < 0 ||
    !(engine._needle_models() & 2)
  ) {
    throw new Error('Whistle model initialization failed')
  }

  function convert(data, sampleSize, read) {
    if (data.length % sampleSize) throw new Error('invalid PCM bytes')
    const samples = data.length / sampleSize
    if (samples > samplesPerWindow) throw new Error('too much PCM')
    const floats = new Float32Array(engine.HEAPU8.buffer, input, samples)
    for (let index = 0; index < samples; index++) floats[index] = read(data, index * sampleSize)
    return samples
  }

  function invoke(name, types, args) {
    const status = engine.ccall(
      name,
      'number',
      [...types, 'number', 'number'],
      [...args, output, capacity],
    )
    if (status < 0) throw new Error('Whistle transcription failed')
    return JSON.parse(engine.UTF8ToString(output))
  }

  return {
    transcribe(data, options) {
      const samples = convert(data, 4, (bytes, offset) => bytes.readFloatLE(offset))
      return invoke(
        'needle_transcribe',
        ['number', 'number', 'string', 'string', 'number'],
        [input, samples, options.language, options.keywords, options.words ? 1 : 0],
      )
    },
    stream(data, options) {
      const samples = convert(data, 2, (bytes, offset) => bytes.readInt16LE(offset) / 32768)
      return invoke(
        'needle_stream_transcribe_process',
        ['number', 'number', 'string', 'string'],
        [input, samples, options.language, options.keywords],
      )
    },
    stop() {
      return invoke('needle_stream_transcribe_stop', [], [])
    },
  }
}

async function transcribe() {
  const data = []
  for await (const chunk of process.stdin) data.push(chunk)
  const request = Buffer.concat(data)
  const headerEnd = request.indexOf(10)
  if (headerEnd < 0) throw new Error('missing transcription options')
  const options = JSON.parse(request.subarray(0, headerEnd).toString('utf8'))
  const pcm = request.subarray(headerEnd + 1)
  const model = await loadEngine()
  const result = []
  const blockSize = samplesPerWindow * 4
  for (let offset = 0; offset < pcm.length; offset += blockSize) {
    result.push(model.transcribe(pcm.subarray(offset, offset + blockSize), options))
  }
  process.stdout.write(JSON.stringify(result))
}

async function stream() {
  const lines = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
  let options
  let model
  for await (const line of lines) {
    if (options === undefined) {
      options = JSON.parse(line)
      continue
    }
    model ??= await loadEngine()
    const result = model.stream(Buffer.from(line, 'base64'), options)
    await outputLine(result)
  }
  if (model) await outputLine(model.stop())
}

function outputLine(value) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

const run = mode === 'stream' ? stream : transcribe
run().catch(() => {
  process.exitCode = 1
})
