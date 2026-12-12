import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const { createProvider, provider } = await import(pathToFileURL(process.argv[2]))
const [directory, ...extensions] = process.argv.slice(3)
if (directory) {
  let result
  try {
    result = { records: await createProvider({ extensions }).readDirectory(directory) }
  } catch ({ code, path, reason, line }) {
    result = { error: { code, path, reason, line } }
  }
  process.stdout.write(JSON.stringify(result))
} else {
  const { path, sources } = JSON.parse(await text(process.stdin))
  const records = sources.map((source) => {
    try {
      return { record: provider.parse({ path, source }, { requiredFields: ['title'] }) }
    } catch ({ code, path, reason, line }) {
      return { error: { code, path, reason, line } }
    }
  })
  process.stdout.write(JSON.stringify(records))
}
