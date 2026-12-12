import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, edgeUrl] = process.argv.slice(2)
assert.equal(new URL(edgeUrl).hostname, '127.0.0.1')
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { createProvider } = await load('api-analytics-axiom')
const { createLogger, splitLogArgs } = await load('api-logger-axiom')
const options = {
  token: 'rust-fixture-token',
  dataset: 'rust-provider-events',
  orgId: 'rust-fixture-org',
  edgeUrl,
  service: 'rust-api',
  env: 'rust-stamp',
  flushIntervalMs: 60_000,
}
const provider = createProvider(options)
assert.equal(provider.enabled, true)
await provider.identify({
  userId: 'rust-user',
  name: 'Rust Fixture',
  traits: { email: 'discard', empty: '', project: 'rust-shapes', active: false },
})
await provider.track({
  name: 'rust-property-update',
  anonymousId: 'rust-visitor',
  timestamp: new Date('2026-01-02T03:04:05.000Z'),
  properties: { empty: '', count: 0 },
})
await provider.page({
  name: 'rust-settings',
  properties: { name: 'discard', url: 'discard', empty: '', count: 0 },
})
await provider.group('rust-team', { empty: '', count: 0 })
await provider.shutdown({ deadlineMs: 2_000 })
const local = []
const forwarded =
  (level) =>
  (...args) =>
    local.push([level, splitLogArgs(args).message])
const logger = createLogger({
  ...options,
  level: 'warn',
  inner: { debug: forwarded('debug'), warn: forwarded('warn') },
})
logger.debug('rust-local-only')
logger.warn('rust-log', 0.0000001, { kind: 'rust-fixture', count: 0 }, [null, true])
await logger.shutdown({ deadlineMs: 2_000 })
const objectLogger = createLogger({ ...options, inner: null, fieldsMode: 'object' })
objectLogger.info({ kind: 'rust-object-only' })
await objectLogger.shutdown({ deadlineMs: 2_000 })
process.stdout.write(JSON.stringify(local))
