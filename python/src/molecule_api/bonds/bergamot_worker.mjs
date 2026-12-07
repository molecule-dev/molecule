import { readFile } from 'node:fs/promises'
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
  const provider = runtime.createProvider(JSON.parse(encodedConfig))
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  process.stdout.write('{"ready":true}\n')
  for await (const line of lines) {
    try {
      const request = JSON.parse(line)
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
      const code =
        error?.code === 'UNSUPPORTED_LANGUAGE_PAIR' ? error.code : 'BERGAMOT_RUNTIME_ERROR'
      process.stdout.write(JSON.stringify({ error: code }) + '\n')
    }
  }
}

await run().catch(() => {
  process.exitCode = 1
})
