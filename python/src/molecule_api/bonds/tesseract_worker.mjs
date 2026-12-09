import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { stdin, stdout } from 'node:process'

const [root, cachePath, version] = process.argv.slice(2)
const load = createRequire(join(root, 'package.json'))
for (const name of ['tesseract.js', 'tesseract.js-core']) {
  const manifest = join(root, 'node_modules', name, 'package.json')
  if (JSON.parse(readFileSync(manifest, 'utf8')).version !== version) {
    throw new Error('Tesseract WASM runtime version mismatch')
  }
}
const { createWorker } = load('tesseract.js')
const workers = new Map()
const input = createInterface({ input: stdin, crlfDelay: Infinity })

function getWorker(language, models) {
  const key = JSON.stringify([language, models])
  if (workers.has(key)) return workers.get(key)
  const worker = new Promise((resolve, reject) => {
    createWorker(language, 1, {
      cachePath,
      ...(models ? { langPath: models, gzip: false, cacheMethod: 'none' } : {}),
      errorHandler: reject,
    }).then(resolve, reject)
  })
  workers.set(key, worker)
  worker.catch(() => workers.delete(key))
  return worker
}

try {
  for await (const line of input) {
    let answer
    let worker
    try {
      const { image, language, models } = JSON.parse(line)
      worker = await getWorker(language, models)
      const { data } = await worker.recognize(Buffer.from(image, 'base64'))
      answer = { text: data.text ?? '', confidence: data.confidence }
    } catch {
      answer = { error: 'Tesseract WASM recognition failed', restart: !worker }
    }
    await new Promise((resolve, reject) => {
      stdout.write(JSON.stringify(answer) + '\n', (error) => (error ? reject(error) : resolve()))
    })
    if (answer.restart) break
  }
} finally {
  await Promise.allSettled([...workers.values()].map(async (worker) => (await worker).terminate()))
}
