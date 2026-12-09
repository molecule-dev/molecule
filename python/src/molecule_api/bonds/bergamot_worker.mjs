import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

async function run() {
  const [packageDirectory, encodedConfig] = process.argv.slice(2)
  const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'))
  if (manifest.name !== '@molecule/api-ai-translation-bergamot' || manifest.version !== '1.1.3') {
    throw new Error('The required Bergamot runtime version is unavailable')
  }
  const runtime = await import(pathToFileURL(join(packageDirectory, 'dist', 'index.js')))
  const { usePythonEngine, usePythonFetch, ...config } = JSON.parse(encodedConfig)
  const callbacks = new Map()
  let nextId = 0
  function invoke(method, value) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      callbacks.set(id, { resolve, reject })
      process.stdout.write(JSON.stringify({ callback: { id, method, value } }) + '\n')
    })
  }
  const provider = runtime.createProvider({
    ...config,
    ...(usePythonEngine
      ? { engine: { translate: (request) => invoke('translate', request), async close() {} } }
      : {}),
    ...(usePythonFetch
      ? {
          async fetch(url) {
            const { status, bodyFile } = await invoke('fetch', String(url))
            if (!bodyFile) return new Response(null, { status })
            try {
              return new Response(await readFile(bodyFile), { status })
            } finally {
              await unlink(bodyFile)
            }
          },
        }
      : {}),
  })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  process.stdout.write('{"ready":true}\n')
  async function execute(request) {
    try {
      let result
      if (request.operation === 'translate') {
        result = await provider.translate(request.params)
      } else if (request.operation === 'languages') {
        result = await provider.getSupportedLanguages(request.type)
      } else if (request.operation === 'usage') {
        const { characterCount } = await provider.getUsage()
        result = { characterCount }
      } else {
        throw new Error('Unknown Bergamot request')
      }
      process.stdout.write(JSON.stringify({ result }) + '\n')
    } catch (error) {
      const response =
        error?.code === 'UNSUPPORTED_LANGUAGE_PAIR'
          ? { error: error.code, sourceLang: error.sourceLang, targetLang: error.targetLang }
          : { error: 'BERGAMOT_RUNTIME_ERROR' }
      process.stdout.write(JSON.stringify(response) + '\n')
    }
  }

  let operation = Promise.resolve()
  for await (const line of lines) {
    const request = JSON.parse(line)
    if ('callbackId' in request) {
      const callback = callbacks.get(request.callbackId)
      callbacks.delete(request.callbackId)
      if (request.failed) callback?.reject(new Error('Bergamot callback failed'))
      else callback?.resolve(request.result)
    } else {
      operation = operation.then(() => execute(request))
    }
  }
  for (const callback of callbacks.values()) callback.reject(new Error('Bergamot input closed'))
  await operation
}

await run().catch(() => {
  process.exitCode = 1
})
