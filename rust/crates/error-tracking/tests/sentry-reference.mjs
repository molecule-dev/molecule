import { pathToFileURL } from 'node:url'

const { provider } = await import(pathToFileURL(process.argv[2]).href)
const noCapture = provider.captureMessage('rust-disabled-sentry') === undefined
const disabled = (await provider.flush(3000)) && noCapture
const dsn = process.env.MOLECULE_FIXTURE_DSN
if (!dsn || new URL(dsn).hostname !== '127.0.0.1') throw new Error('Expected a loopback fixture')
process.env.SENTRY_DSN = dsn
provider.setUser({ id: 'rust-scope', email: 'rust-sentry@example.test' })
const exception = provider.captureException(new Error('rust-differential-exception'), {
  tags: { fixture: true },
  user: { id: 'rust-override' },
  extra: { fixture: 'rust-extra' },
  request: { method: 'GET', url: 'https://example.test/rust-events' },
})
provider.setUser(null)
const message = provider.captureMessage('rust-differential-message', 'warning', {
  tags: { fixture: 7 },
})
const flushed = await provider.flush(3000)
for (const name of [
  'rust-transaction-limit',
  'rust-clear-retry',
  'rust-error-limit',
  'rust-throttled',
]) {
  provider.captureMessage(name)
  await provider.flush(3000)
}
process.stdout.write(
  JSON.stringify({ disabled, flushed, idLengths: [exception.length, message.length] }),
)
