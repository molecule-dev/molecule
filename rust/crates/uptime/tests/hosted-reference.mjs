import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const endpoint = process.argv[2]
assert.equal(new URL(endpoint).hostname, '127.0.0.1')
const { createProvider, DEFAULT_SERVICES_URL, MONITOR_LIMITS, uptimeMoleculeSecretDefinitions } =
  await import(pathToFileURL(process.env.MOLECULE_TEST_UPTIME_HOSTED_JS_MODULE))
const servicesUrl = `${endpoint}///`
const provider = createProvider({ servicesUrl, apiKey: 'rust-synthetic-project-key' })
const input = { url: 'https://example.invalid/rust-check', expectStatus: 200 }
const probe = await provider.probe(input)
const attached = await provider.scheduleMonitor({
  ...input,
  intervalSeconds: 60,
  alertPush: {
    endpoint: 'https://example.invalid/rust-push',
    keys: { p256dh: 'rust-synthetic-push-public', auth: 'rust-synthetic-push-auth' },
  },
})
const paused = await provider.scheduleMonitor({
  ...input,
  id: attached.id,
  intervalSeconds: 120,
  paused: true,
  alertPush: null,
})
const monitors = await provider.listMonitors()
const history = await provider.monitorHistory(paused.id)
const removed = await provider.removeMonitor(paused.id)
const empty = await createProvider({
  servicesUrl: endpoint.replace(/\/services$/, '/empty'),
  apiKey: 'rust-synthetic-project-key',
}).listMonitors()

async function failure(operation) {
  try {
    await operation()
  } catch (error) {
    return { status: error.status, errorKey: error.errorKey ?? null }
  }
  assert.fail('Expected the hosted uptime operation to fail')
}

const errors = [
  await failure(() => provider.probe({ ...input, expectText: 'rust-text', method: 'HEAD' })),
  await failure(() => provider.monitorHistory('rust-monitor', 501)),
  await failure(() => provider.removeMonitor('rust-rate-limit')),
  await failure(() => provider.probe({ ...input, url: 'https://example.invalid/rust-html' })),
  await failure(() => provider.probe({ ...input, url: 'https://example.invalid/rust-missing' })),
  await failure(() => createProvider({ servicesUrl, apiKey: '' }).listMonitors()),
]

process.stdout.write(
  JSON.stringify({
    name: provider.name,
    defaultUrl: DEFAULT_SERVICES_URL,
    limits: MONITOR_LIMITS,
    secrets: uptimeMoleculeSecretDefinitions,
    probe,
    attached,
    paused,
    monitors,
    history,
    removed,
    empty,
    errors,
  }),
)
