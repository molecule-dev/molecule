import { createProvider } from '@molecule/api-ai-embeddings-molecule'
const provider = createProvider({
  servicesUrl: process.argv[2],
  apiKey: 'fixture',
  defaultModel: 'default',
  dimensions: 3,
})
const rows = []
for (const input of [
  [],
  ['one'],
  Array.from({ length: 520 }, (_, i) => 'word' + i),
  Array(27).fill('x'.repeat(32000)),
  ['oversized-error'],
  ['redirect'],
]) {
  try {
    rows.push(await provider.embed({ input }))
  } catch (e) {
    rows.push([e.message, e.status, e.errorKey ?? null, e.retryAfterSeconds ?? null])
  }
}
console.log(JSON.stringify(rows))
