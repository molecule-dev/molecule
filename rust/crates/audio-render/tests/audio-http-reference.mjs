import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [, , module, folder, input] = process.argv
const { createAudioRenderRoutes } = await import(pathToFileURL(module).href)
const routes = createAudioRenderRoutes({
  mediaRoot: folder,
  outputDir: folder,
  validate(_session, { sampleRate = 44100, channels = 2 }) {
    throw new Error(`rust-audio-validator ${sampleRate} ${channels}`)
  },
})
const cases = JSON.parse(await readFile(input, 'utf8'))
const results = []
for (const [, body] of cases) {
  const result = {}
  await routes.enqueue(
    { body, params: {} },
    {
      setStatus: (code) => {
        result.status = code
      },
      sendJson: (data) => {
        result.body = data
      },
    },
  )
  results.push(result)
}
process.stdout.write(JSON.stringify(results))
