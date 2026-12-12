import * as u from '@molecule/api-uptime'
import { createProvider } from '@molecule/api-uptime-fetch'
const data = { limits: u.UPTIME_LIMITS, ips: [], specs: [], verdicts: [], live: [] }
for (const ip of [
  '',
  '::',
  ':::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '128::ab:0:1',
  '1:1:1:1:1:1:1:1',
  '99999::',
  '::ffff:0:0',
  'aa::cc::',
  'ffff:',
  'ab%lo',
  '::ffff:1.2.3.999',
  '::ffff:8.8.8.8:1',
  '::ffff:8.8.8.8',
  '100::',
  '64:ff9b::1',
  '2606:4700:4700::1111',
  'fdff::2',
  'fe80::7',
  'ff02::1',
  '2001:db8::',
  '2001:1::1',
  '2001:3::5',
  '2001:4::',
  '2002::8',
  '2000::',
  '3fff::',
  '4000::',
  '123',
  '256.0.0.1',
  'a.2.3.4',
  '192.0.0.1',
  '192.0.2.5',
  '198.51.100.4',
  '203.0.113.1',
  ...Array.from({ length: 256 }, (_, i) => [
    i + '.2.3.4',
    '172.' + i + '.0.3',
    '100.' + i + '.3.0',
    '192.' + i + '.0.3',
    '198.' + i + '.2.3',
    '169.' + i + '.0.3',
    i.toString(16) + 'ab:cd::1',
  ]).flat(),
]) {
  data.ips.push([ip, u.isPublicIpv4(ip), u.isPublicIpv6(ip), u.ipv6ToBytes(ip)])
}
const url = 'https://example.invalid/'
for (const raw of [
  null,
  [],
  true,
  {},
  'test',
  { url, method: 'HEAD', expectText: 'hey' },
  ...['url', 'method', 'expectText', 'timeoutMs', 'expectStatus', 'degradedLatencyMs'].flatMap(
    (key) =>
      [
        null,
        true,
        -1,
        0,
        1.1,
        99,
        100,
        599,
        600,
        999,
        1000,
        30000,
        30001,
        '',
        'a'.repeat(257),
        'b'.repeat(2049),
        url,
        'ftp://site',
        'GET',
        'HEAD',
        'POST',
        'https://[::1]:8080/',
      ].map((value) => ({ url, [key]: value })),
  ),
]) {
  data.specs.push([raw, u.validateProbeSpec(raw)])
}
for (const extra of [
  {},
  { expectText: 'ok' },
  { expectStatus: 418 },
  { expectText: 'ok', expectStatus: 201 },
]) {
  const spec = u.validateProbeSpec({ url, ...extra }).spec
  for (const httpStatus of [undefined, 100, 200, 201, 299, 301, 399, 400, 418, 599])
    for (const latencyMs of [undefined, 1, 2000, 2001])
      for (const expectTextMatched of [true, false, undefined])
        for (const failure of [undefined, 'deadline']) {
          const obs = { httpStatus, latencyMs, expectTextMatched, failure }
          data.verdicts.push([obs, spec, u.deriveProbeStatus(obs, spec)])
        }
}
data.before = u.hasProvider()
try {
  u.getProvider()
} catch (e) {
  data.error = e.message
}
for (const local of [false, true]) {
  u.setProvider(createProvider({ allowPrivateTargets: local }))
  const base = process.argv[2]
  for (const path of ['/ok', '/redirect', '/loop', '/missing', '/scheme', '/large', '/head']) {
    const spec = {
      url: base + path,
      degradedLatencyMs: 30000,
      ...(path === '/head' ? { method: 'HEAD' } : { expectText: 'ok' }),
    }
    const result = await u.probe(spec)
    data.live.push({ local, spec, result })
  }
}
console.log(JSON.stringify(data))
