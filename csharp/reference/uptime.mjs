import * as api from '@molecule/api-uptime'
import dns from 'node:dns'
const raw = [
  null,
  false,
  [],
  {},
  { url: '' },
  { url: 'x'.repeat(2049) },
  { url: 'ftp://example.com' },
  { url: 'invalid' },
]
const url = 'https://example.org'
for (const [field, values] of Object.entries({
  method: ['HEAD', 'GET', 'post', 'POST'],
  expectText: ['', 'hello', 'a'.repeat(257)],
  timeoutMs: [999, 1000, 30000, 30001],
  expectStatus: [99, 100, 599, 600],
  degradedLatencyMs: [-1, 0, 30000, 30001],
})) {
  for (const value of [...values, true, null, 1.5, '100']) raw.push({ url, [field]: value })
}
raw.push({ url, method: 'HEAD', expectText: 'ready' })
const specs = raw.map((input) => [input, api.validateProbeSpec(input)])
const verdicts = []
for (const expectStatus of [undefined, 204, 302])
  for (const expectText of [undefined, 'ready'])
    for (const httpStatus of [undefined, 100, 200, 204, 299, 300, 302, 399, 400, 503])
      for (const latencyMs of [undefined, 1999, 2000, 2001])
        for (const match of [true, false]) {
          const { spec } = api.validateProbeSpec({ url, expectStatus, expectText })
          const observation = { httpStatus, latencyMs, expectTextMatched: match }
          verdicts.push([observation, spec, api.deriveProbeStatus(observation, spec)])
        }
const addresses = []
for (const ip of [
  '::',
  '::1',
  '2001:db8::1',
  '2001:4860:4860::8888',
  'fc00::1',
  'fe80::1',
  '2002::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '64:ff9b::1',
  'bad',
  'fe80::1%1',
  '2606:4700:4700::1111',
]) {
  addresses.push([ip, api.ipv6ToBytes(ip), api.isPublicIpv6(ip)])
}
const ipv4 = []
for (let i = 0; i < 256; i++)
  for (const suffix of [
    '0.0.1',
    '0.2.1',
    '16.0.1',
    '168.0.1',
    '64.0.1',
    '254.1.1',
    '51.100.1',
    '0.113.1',
  ])
    ipv4.push([i + '.' + suffix, api.isPublicIpv4(i + '.' + suffix)])
const resolved = []
for (const values of [
  [],
  ['8.8.8.8'],
  ['8.8.8.8', '127.0.0.1'],
  ['::1'],
  ['2606:4700:4700::1111', '8.8.8.8'],
]) {
  const list = values.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  dns.promises.lookup = async () => list
  resolved.push([values, api.isDialable(list), await api.resolvePublicAddress('fixture.invalid')])
}
const trace = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  trace.push(e.message)
}
api.setProvider({ probe: async (spec) => ({ spec }) })
trace.push(api.hasProvider(), await api.probe({ url }))
console.log(
  JSON.stringify({ specs, verdicts, addresses, ipv4, resolved, trace, limits: api.UPTIME_LIMITS }),
)
