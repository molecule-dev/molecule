import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { runInThisContext } from 'node:vm'

const MODEL_CONFIG = `
beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 1024
workspace: 128
max-length-factor: 2.0
skip-cost: true
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
alignment: soft
`

const ALIGNMENT = {
  model: 256,
  lex: 64,
  vocab: 64,
  srcvocab: 64,
  trgvocab: 64,
}

async function loadRuntime(gluePath, wasmPath) {
  const source = readFileSync(gluePath, 'utf8')
  const loadBergamot = runInThisContext(
    '(function () {\n' + source + '\nreturn loadBergamot\n})()',
    { filename: gluePath },
  )
  const log = console.log
  console.log = () => undefined
  try {
    return await new Promise((resolve, reject) => {
      const module = loadBergamot({
        INITIAL_MEMORY: 234291200,
        wasmBinary: readFileSync(wasmPath),
        print: () => undefined,
        printErr: () => undefined,
        onAbort: (reason) => reject(new Error('Bergamot runtime aborted: ' + String(reason))),
        onRuntimeInitialized: () => resolve(module),
      })
    })
  } finally {
    console.log = log
  }
}

function loadModel(bergamot, spec) {
  function memory(role, path) {
    const raw = readFileSync(path)
    const buffer = new bergamot.AlignedMemory(raw.byteLength, ALIGNMENT[role])
    buffer.getByteArrayView().set(raw)
    return buffer
  }
  const vocabs = new bergamot.AlignedMemoryList()
  if (spec.files.vocab) {
    vocabs.push_back(memory('vocab', spec.files.vocab))
  } else if (spec.files.srcvocab && spec.files.trgvocab) {
    vocabs.push_back(memory('srcvocab', spec.files.srcvocab))
    vocabs.push_back(memory('trgvocab', spec.files.trgvocab))
  } else {
    throw new Error('Bergamot model ' + spec.key + ' has no vocabulary')
  }
  return new bergamot.TranslationModel(
    spec.from,
    spec.to,
    MODEL_CONFIG,
    memory('model', spec.files.model),
    memory('lex', spec.files.lex),
    vocabs,
    null,
  )
}

function translateBatch(state, input, html) {
  const { bergamot, service, models } = state
  const out = [...input]
  const positions = []
  const edges = []
  const texts = new bergamot.VectorString()
  const options = new bergamot.VectorResponseOptions()
  let responses = null
  try {
    input.forEach((text, i) => {
      const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)
      if (!match || match[2] === '') return
      positions.push(i)
      edges.push([match[1], match[3]])
      texts.push_back(match[2])
      options.push_back({ qualityScores: false, alignment: html, html })
    })
    if (positions.length === 0) return out
    responses =
      models.length === 1
        ? service.translate(models[0], texts, options)
        : service.translateViaPivoting(models[0], models[1], texts, options)
    positions.forEach((position, k) => {
      out[position] = edges[k][0] + responses.get(k).getTranslatedText() + edges[k][1]
    })
    return out
  } finally {
    if (typeof texts.delete === 'function') texts.delete()
    if (typeof options.delete === 'function') options.delete()
    if (responses && typeof responses.delete === 'function') responses.delete()
  }
}

function writeReply(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

let state = null
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

for await (const line of rl) {
  if (!line) continue
  try {
    const message = JSON.parse(line)
    if (message.type === 'init') {
      if (
        !Array.isArray(message.models) ||
        message.models.length < 1 ||
        message.models.length > 2
      ) {
        throw new Error('Bergamot takes one or two models')
      }
      const bergamot = await loadRuntime(message.glue, message.wasm)
      const service = new bergamot.BlockingService({ cacheSize: 0 })
      const models = message.models.map((spec) => loadModel(bergamot, spec))
      state = { bergamot, service, models }
      writeReply({ ready: true })
    } else if (message.type === 'translate') {
      if (!state) throw new Error('Bergamot worker not initialized')
      const texts = translateBatch(state, message.texts, Boolean(message.html))
      writeReply({ texts })
    } else if (message.type === 'close') {
      break
    } else {
      throw new Error('Unknown Bergamot worker message type')
    }
  } catch (error) {
    writeReply({ error: error instanceof Error ? error.message : String(error) })
    if (!state) break
  }
}

if (state) {
  for (const model of state.models) {
    if (model && typeof model.delete === 'function') model.delete()
  }
}
