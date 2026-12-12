import Mixpanel from 'mixpanel'
import { createProvider } from '@molecule/api-analytics-mixpanel'
const requests = []
const init = Mixpanel.init
Mixpanel.init = (token, config) => {
  const client = init(token, config)
  client.send_request = ({ endpoint, data }, cb) => {
    if (data.properties) {
      delete data.properties.mp_lib
      delete data.properties.$lib_version
    }
    requests.push({ endpoint, data })
    cb(data.event === 'failed' ? new Error('unavailable') : null)
  }
  return client
}
const provider = createProvider({ token: 'fixture', groupType: 'team', host: 'analytics.invalid' })
await provider.identify({
  userId: 'id',
  email: 'a@example.org',
  name: 'Ana',
  traits: { flag: false, $name: 'custom' },
})
await provider.track({
  name: 'hit',
  userId: 'user',
  anonymousId: 'anon',
  timestamp: new Date('2025-01-02T03:04:05.987Z'),
  properties: { n: 2 },
})
await provider.track({ name: 'guest', anonymousId: 'guest' })
await provider.track({ name: 'override', properties: { distinct_id: 'manual', time: 12345 } })
await provider.page({
  anonymousId: 'anon',
  name: 'home',
  category: 'visit',
  url: 'https://example.org/',
  path: '/',
  referrer: 'source',
  properties: { page_name: 'start' },
})
await provider.page({})
await provider.group('g', { score: 22 })
await provider.group('g')
await provider.flush()
let error
try {
  await provider.track({ name: 'failed' })
} catch (e) {
  error = e.message
}
const disabled = createProvider({ token: '' })
await disabled.track({ name: 'disabled' })
await disabled.group('g')
await disabled.page({})
await disabled.identify({ userId: 'none' })
await disabled.flush()
console.log(JSON.stringify({ requests, error }))
