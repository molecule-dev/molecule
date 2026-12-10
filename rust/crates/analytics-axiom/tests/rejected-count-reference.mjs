import { pathToFileURL } from 'node:url'

const [entry, edgeUrl] = process.argv.slice(2)
const { createAxiomIngester } = await import(pathToFileURL(entry))
const ingester = createAxiomIngester({
  token: 'rust-fixture-token',
  dataset: 'rust-acknowledgments',
  edgeUrl,
  flushIntervalMs: 60_000,
  maxBatchEvents: 4,
  timeoutMs: 3_000,
  warn: () => {},
})
const reports = []
try {
  for (let batch = 0; batch < 3; batch++) {
    for (let line = 0; line < 3; line++) {
      ingester.ingest({ kind: 'log', level: 'info', message: 'rust-fixture-log' })
    }
    await ingester.flush()
    reports.push(ingester.stats())
  }
} finally {
  await ingester.shutdown()
}
process.stdout.write(JSON.stringify(reports))
