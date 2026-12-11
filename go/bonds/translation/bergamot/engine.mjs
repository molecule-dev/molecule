import { readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'

const config = `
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

async function runtime(input) {
  const source = readFileSync(input.glue, 'utf8')
  const load = runInThisContext('(function(){\n' + source + '\nreturn loadBergamot\n})()')
  const log = console.log
  console.log = () => undefined
  try {
    return await new Promise((resolve, reject) => {
      const module = load({
        INITIAL_MEMORY: 234291200,
        wasmBinary: readFileSync(input.wasm),
        print: () => undefined,
        printErr: () => undefined,
        onAbort: () => reject(new Error('Bergamot initialization failed')),
        onRuntimeInitialized: () => resolve(module),
      })
    })
  } finally {
    console.log = log
  }
}

function loadModel(module, spec) {
  function memory(name, align) {
    const raw = readFileSync(spec.files[name])
    const buffer = new module.AlignedMemory(raw.byteLength, align)
    buffer.getByteArrayView().set(raw)
    return buffer
  }
  const vocabs = new module.AlignedMemoryList()
  if (spec.files.vocab) {
    vocabs.push_back(memory('vocab', 64))
  } else {
    vocabs.push_back(memory('srcvocab', 64))
    vocabs.push_back(memory('trgvocab', 64))
  }
  return new module.TranslationModel(
    spec.from,
    spec.to,
    config,
    memory('model', 256),
    memory('lex', 64),
    vocabs,
    null,
  )
}

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const module = await runtime(input)
const models = input.models.map((spec) => loadModel(module, spec))
const texts = new module.VectorString()
const options = new module.VectorResponseOptions()
for (const text of input.texts) {
  texts.push_back(text)
  options.push_back({ qualityScores: false, alignment: false, html: input.html })
}
const service = new module.BlockingService({ cacheSize: 0 })
const translated =
  models.length === 1
    ? service.translate(models[0], texts, options)
    : service.translateViaPivoting(models[0], models[1], texts, options)
const output = []
for (let i = 0; i < translated.size(); i++) output.push(translated.get(i).getTranslatedText())
process.stdout.write(JSON.stringify(output))
