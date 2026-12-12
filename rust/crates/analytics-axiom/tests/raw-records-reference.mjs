import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, edgeUrl] = process.argv.slice(2)
const { createAxiomIngester } = await import(pathToFileURL(entry))
const ingester = createAxiomIngester({
  token: 'rust-fixture-token',
  dataset: 'rust-raw-events',
  edgeUrl,
  flushIntervalMs: 60_000,
  stamp: { env: 'rust-stamp', service: 'rust-api' },
  warn: () => {},
  beforeSend(record) {
    if (record.skip) return null
    assert.equal(record.service, 'rust-api')
    assert.equal(typeof record._time, 'string')
    return { ...record, value: '[redacted]' }
  },
})
ingester.ingest({
  event: 'rust-explicit-time',
  _time: '2026-01-02T03:04:05.000Z',
  env: 'rust-event',
  empty: '',
  value: 'rust-placeholder',
})
ingester.ingest({ event: 'rust-generated-time', value: 'rust-placeholder' })
ingester.ingest({ event: 'rust-filtered', skip: true })
await ingester.flush()
const afterFlush = ingester.stats()
await ingester.shutdown()
ingester.ingest({ event: 'rust-closed' })
process.stdout.write(JSON.stringify({ afterFlush, afterClose: ingester.stats() }))
