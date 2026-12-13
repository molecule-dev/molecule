import * as api from '@molecule/api-uptime'
import { createProvider } from '@molecule/api-uptime-fetch'
const url = 'https://example.test/'
const specs = [
  null,
  [],
  {},
  { url: '' },
  { url: 'bad' },
  { url: 'file:///test' },
  ...[
    {},
    { method: 'post' },
    { timeoutMs: 999 },
    { timeoutMs: 1000, method: 'HEAD' },
    { expectStatus: 600 },
    { expectText: '' },
    { expectText: 'ready', method: 'HEAD' },
    { degradedLatencyMs: -1 },
    { degradedLatencyMs: 0, timeoutMs: 30000, expectStatus: 204 },
  ].map((s) => ({ url, ...s })),
]
const validation = specs.map((s) => [s, api.validateProbeSpec(s)])
const addresses = [
  '127.0.0.1',
  '0.0.0.0',
  '10.1.1.1',
  '169.254.1.1',
  '192.0.2.1',
  '198.51.100.1',
  '8.8.8.8',
  '100.64.0.1',
  '224.1.1.1',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  'fe80::2',
  '2001:db8::1',
  '2606:4700:4700::1111',
  '::',
  'fc00::1',
  '::1%lo',
  '::1::1',
].map((ip) => [ip, api.isPublicIpv4(ip), api.isPublicIpv6(ip), api.ipv6ToBytes(ip)])
const statuses = []
for (const spec of [
  { degradedLatencyMs: 20 },
  { expectStatus: 404, degradedLatencyMs: 2000 },
  { expectText: 'ready', degradedLatencyMs: 1000 },
]) {
  for (const obs of [
    {},
    { failure: 'offline' },
    { httpStatus: 200, latencyMs: 21 },
    { httpStatus: 204 },
    { httpStatus: 301 },
    { httpStatus: 404 },
    { httpStatus: 503, expectTextMatched: false },
    { httpStatus: 200, expectTextMatched: false },
  ]) {
    statuses.push([spec, obs, api.deriveProbeStatus(obs, spec)])
  }
}
let missing
try {
  api.getProvider()
} catch (e) {
  missing = e.message
}
const probes = []
if (process.argv[2]) {
  for (const [path, opts, allowPrivateTargets] of [
    ['/', {}, false],
    ['/', { expectText: 'hello' }, true],
    ['/', { method: 'HEAD' }, true],
    ['/move', { method: 'HEAD' }, true],
    ['/loop', {}, true],
    ['/fail', { expectText: 'missing' }, true],
    ['/large', { expectText: 'end' }, true],
    ['/refuse', {}, true],
  ]) {
    const spec = { url: process.argv[2] + path, ...opts }
    api.setProvider(createProvider({ allowPrivateTargets }))
    const { checkedAt, latencyMs, ...result } = await api.probe(spec)
    probes.push({ spec, allowPrivateTargets, result, timed: latencyMs !== undefined })
  }
}
console.log(JSON.stringify({ missing, validation, addresses, statuses, probes }))
