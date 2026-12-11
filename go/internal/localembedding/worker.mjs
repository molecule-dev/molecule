import { createInterface } from 'node:readline'

// Stdout carries the worker protocol. Dependency diagnostics use stderr.
console.log = (...args) => console.error(...args)
console.info = console.log

async function load(settings) {
  const transformers = await import('@huggingface/transformers')
  const { AutoConfig, AutoModel, AutoProcessor, AutoTokenizer, RawImage, env, pipeline } =
    transformers
  if (settings.modelPath) env.localModelPath = settings.modelPath
  if (settings.cacheDir) env.cacheDir = settings.cacheDir
  env.allowRemoteModels = settings.allowRemote
  env.allowLocalModels = true
  const session_options = { intraOpNumThreads: settings.threads, interOpNumThreads: 1 }
  if (settings.kind === 'local') {
    const extractor = await pipeline('feature-extraction', settings.model, { session_options })
    return async (batch) => {
      const tensor = await extractor(
        batch.map((input) => input.text),
        { pooling: settings.pooling, normalize: settings.normalize },
      )
      return tensor.tolist()
    }
  }
  const config = await AutoConfig.from_pretrained(settings.model)
  if (!settings.modalities.includes('image')) config.vision_config = null
  if (!settings.modalities.includes('audio')) config.audio_config = null
  const [model, tokenizer, processor] = await Promise.all([
    AutoModel.from_pretrained(settings.model, {
      config,
      dtype: settings.dtype,
      device: settings.device,
      session_options,
    }),
    AutoTokenizer.from_pretrained(settings.model),
    settings.modalities.length > 1 ? AutoProcessor.from_pretrained(settings.model) : null,
  ])
  return async (batch) => {
    if (batch.every((input) => !input.image && !input.audio)) {
      const output = await model(
        tokenizer(
          batch.map((input) => input.text),
          { padding: true, truncation: true },
        ),
      )
      return output.sentence_embedding.tolist()
    }
    const vectors = []
    for (const input of batch) {
      const image = input.image
        ? await RawImage.fromBlob(new Blob([new Uint8Array(Buffer.from(input.image, 'base64'))]))
        : null
      const audio = input.audio ? decodeWave(Buffer.from(input.audio, 'base64')) : null
      const tokens =
        input.text === undefined
          ? await processor(null, image, audio)
          : await processor([input.text], image && [[image]], audio && [[audio]])
      const output = await model(tokens)
      vectors.push(output.sentence_embedding.tolist()[0])
    }
    return vectors
  }
}

function decodeWave(bytes) {
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('invalid WAV container')
  }
  let format, channels, rate, depth, data
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const kind = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    if (size > bytes.length - start) throw new Error('invalid WAV chunk size')
    if (kind === 'fmt ' && size >= 16) {
      format = bytes.readUInt16LE(start)
      channels = bytes.readUInt16LE(start + 2)
      rate = bytes.readUInt32LE(start + 4)
      depth = bytes.readUInt16LE(start + 14)
      if (format === 0xfffe && size >= 26) format = bytes.readUInt16LE(start + 24)
    } else if (kind === 'data' && data === undefined) {
      data = bytes.subarray(start, start + size)
    }
    offset = start + size + (size % 2)
  }
  const integer = format === 1 && [8, 16, 24, 32].includes(depth)
  const float = format === 3 && [32, 64].includes(depth)
  if (
    !data ||
    !(integer || float) ||
    !(channels >= 1 && channels <= 32) ||
    !(rate >= 1000 && rate <= 384000)
  ) {
    throw new Error('unsupported WAV format')
  }
  const size = depth / 8
  const frame = size * channels
  const frames = Math.floor(data.length / frame)
  if (!frames || frames > rate * 300) throw new Error('WAV duration outside the allowed range')
  function sample(index) {
    let sum = 0
    for (let i = 0; i < channels; i++) {
      const start = index * frame + i * size
      let value
      if (float) value = depth === 32 ? data.readFloatLE(start) : data.readDoubleLE(start)
      else if (depth === 8) value = (data[start] - 128) / 128
      else value = data.readIntLE(start, size) / 2 ** (depth - 1)
      if (!Number.isFinite(value)) throw new Error('invalid WAV sample')
      sum += value
    }
    // The published decoder writes each mono frame to Float32 before resampling.
    return Math.fround(sum / channels)
  }
  const ratio = rate / 16000
  const result = new Float32Array(Math.floor(frames / ratio))
  for (let i = 0; i < result.length; i++) {
    const position = i * ratio
    const base = Math.floor(position)
    const fraction = position - base
    const left = sample(base)
    const right = fraction ? sample(Math.min(base + 1, frames - 1)) : left
    result[i] = left * (1 - fraction) + right * fraction
  }
  return result
}

let infer
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const { settings, batch } = JSON.parse(line)
    infer ??= await load(settings)
    const vectors = await infer(batch)
    if (
      !Array.isArray(vectors) ||
      vectors.some((v) => !Array.isArray(v) || v.some((n) => !Number.isFinite(n)))
    ) {
      throw new Error('invalid model output')
    }
    process.stdout.write(`${JSON.stringify({ vectors })}\n`)
  } catch {
    process.stdout.write('{}\n')
  }
}
