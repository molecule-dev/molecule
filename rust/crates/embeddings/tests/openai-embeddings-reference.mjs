import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module).href)
const provider = createProvider({
  apiKey: 'rust-openai-fixture',
  baseUrl,
  defaultModel: 'rust-fixture-model',
  dimensions: 2,
})
const reports = []
for (const input of ['rust-sparse', 'rust-sparse-usage', 'rust-large']) {
  reports.push(await provider.embed({ input }))
}
process.stdout.write(JSON.stringify(reports))
