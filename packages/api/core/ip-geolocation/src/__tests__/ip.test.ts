/**
 * Tests for IP address parsing and bogon detection.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isBogonIp, normalizeIp } from '../ip.js'

describe('normalizeIp', () => {
  it.each([
    ['8.8.8.8', '8.8.8.8'],
    ['  8.8.8.8\t', '8.8.8.8'],
    ['2001:4860:4860::8888', '2001:4860:4860::8888'],
    ['2001:4860:4860:0:0:0:0:8888', '2001:4860:4860::8888'],
    ['2001:DB8:0:0::1', '2001:db8::1'],
    ['::1', '::1'],
    ['::', '::'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::FFFF:8.8.8.8', '8.8.8.8'],
    ['::ffff:7f00:1', '127.0.0.1'],
    ['0000:0000:0000:0000:0000:ffff:255.255.255.255', '255.255.255.255'],
  ])('canonicalizes %j to %j', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected)
  })

  it.each([
    '',
    '   ',
    'unknown',
    'localhost',
    '../me',
    '1.2.3.4?token=leak',
    '1.2.3.4/me',
    '1.2.3.4#x',
    '203.0.113.7:4711',
    '[::1]',
    '[::1]:443',
    'fe80::1%eth0',
    'fe80::1%25eth0',
    '10.0.0.0/8',
    '203.0.113.7, 10.0.0.1',
    '01.2.3.4',
    '256.1.1.1',
    '1.2.3',
    '2001:db8::1::2',
    'a'.repeat(46),
  ])('rejects %j', (input) => {
    expect(normalizeIp(input)).toBeUndefined()
  })

  it.each([undefined, null, 42, ['8.8.8.8'], { ip: '8.8.8.8' }])(
    'rejects the non-string %j',
    (input) => {
      expect(normalizeIp(input)).toBeUndefined()
    },
  )

  it('only ever returns hex digits, dots and colons (safe in a URL path)', () => {
    for (const input of ['8.8.8.8', '2001:DB8::ABCD', '::ffff:1.2.3.4', '::']) {
      expect(normalizeIp(input)).toMatch(/^[0-9a-f.:]+$/)
    }
  })
})

describe('isBogonIp', () => {
  it.each([
    '0.0.0.0',
    '0.255.255.255',
    '10.1.2.3',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.10',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.20',
    '203.0.113.7',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b:1::1',
    '100::1',
    '2001:10::1',
    '2001:db8::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    // 6to4, Teredo and NAT64 addresses that carry an IPv4 bogon.
    '2002:a00:1::1',
    '2002:c0a8:101::1',
    '2001:0:7f00:1::1',
    '64:ff9b::a00:1',
  ])('classifies %j as a bogon', (ip) => {
    expect(isBogonIp(ip)).toBe(true)
  })

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '100.63.255.255',
    '100.128.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.0.1.1',
    '198.17.255.255',
    '198.20.0.0',
    '223.255.255.255',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '2002:808:808::1',
    '2001:0:808:808::1',
    '64:ff9b::808:808',
  ])('classifies %j as public', (ip) => {
    expect(isBogonIp(ip)).toBe(false)
  })

  it.each(['', 'unknown', '10.0.0.0/8', '[::1]', 'fe80::1%eth0'])(
    'answers false for the non-address %j',
    (value) => {
      expect(isBogonIp(value)).toBe(false)
    },
  )
})
