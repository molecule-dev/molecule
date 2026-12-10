import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const { provider } = await import(pathToFileURL(process.argv[2]))
const { path, sources } = JSON.parse(await text(process.stdin))
const records = sources.map((source) => {
  try {
    return { record: provider.parse({ path, source }, { requiredFields: ['title'] }) }
  } catch ({ code, path, reason, line }) {
    return { error: { code, path, reason, line } }
  }
})
process.stdout.write(JSON.stringify(records))
