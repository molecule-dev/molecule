import * as U from '@molecule/api-uptime'
const url = 'https://example.test/a?b=1'
const out = { limits: U.UPTIME_LIMITS }
out.inputs = [
  null,
  [],
  1,
  {},
  { url: 1 },
  { url: '' },
  { url: '/path' },
  { url: 'file:///x' },
  { url: 'http://[' },
  { url: 'http://' + 'a'.repeat(2048) },
  { url, extra: true },
  { url, method: 'HEAD', expectText: 'text' },
  ...Object.entries({
    method: ['post', 'GET', 'HEAD', null],
    timeoutMs: [null, 0, '1', 999, 1000, 1234.5, 30000, 30001],
    expectStatus: [null, '200', 99, 100, 599, 600],
    expectText: [null, '', false, 'yes', '😀'.repeat(129)],
    degradedLatencyMs: [null, '0', -1, 0, 30000, 30001],
  }).flatMap(([k, values]) => values.map((v) => ({ url, [k]: v }))),
].map((s) => [s, U.validateProbeSpec(s)])
out.verdicts = []
for (const extra of [
  {},
  { expectText: 'ok' },
  { expectStatus: 301 },
  { expectStatus: 500, expectText: 'err' },
]) {
  const s = U.validateProbeSpec({ url, ...extra }).spec
  for (const o of [
    {},
    { failure: 'no' },
    { failure: '' },
    ...[201, 301, 399, 403, 500].flatMap((httpStatus) =>
      [false, true].flatMap((expectTextMatched) =>
        [2000, 2001].map((latencyMs) => ({ httpStatus, expectTextMatched, latencyMs })),
      ),
    ),
  ]) {
    out.verdicts.push([s, o, U.deriveProbeStatus(o, s)])
  }
}
out.v4 = Array.from({ length: 256 }, (_, i) => i + '.1.2.3')
  .concat([
    '8.8',
    '999.1.1.1',
    '127.0.0.1',
    '172.16.0.1',
    '100.64.0.1',
    '192.0.2.1',
    '203.0.113.1',
    '169.254.169.254',
    '198.51.100.1',
    '198.19.1.1',
    '192.168.1.1',
  ])
  .map((ip) => [ip, U.isPublicIpv4(ip)])
out.v6 = [
  '::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '2001:db8::1',
  '2001:0::1',
  '2002::',
  '2001:4860:4860::8888',
  '2606:4700:4700::1111',
  'fc00::',
  'fe80::1%lo',
  '64:ff9b::1',
  '1::2::3',
  'FF00::',
  'bad',
].map((ip) => [ip, U.ipv6ToBytes(ip), U.isPublicIpv6(ip)])
out.resolved = await Promise.all(
  ['8.8.4.4', '::1', '127.0.0.1', '2606:4700:4700::1111'].map(async (v) => [
    v,
    await U.resolvePublicAddress(v),
  ]),
)
out.groups = [
  [],
  [{ family: 4, address: '8.8.8.8' }],
  [
    { family: 4, address: '8.8.8.8' },
    { family: 6, address: '::1' },
  ],
].map((g) => [g, U.isDialable(g)])
out.has = U.hasProvider()
try {
  U.getProvider()
} catch (e) {
  out.error = e.message
}
U.setProvider({ probe: (s) => ({ input: s }) })
out.dispatch = await U.probe({ url })
console.log(JSON.stringify(out))
