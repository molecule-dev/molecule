/**
 * Tests for mapping IPinfo records to the core `IpGeoLocation`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { toIpGeoLocation } from '../location.js'

describe('toIpGeoLocation', () => {
  it('maps a full IPinfo record', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        ip: '8.8.8.8',
        hostname: 'dns.google',
        city: 'Mountain View',
        region: 'California',
        country: 'US',
        loc: '37.4056,-122.0775',
        org: 'AS15169 Google LLC',
        postal: '94043',
        timezone: 'America/Los_Angeles',
        anycast: true,
      }),
    ).toEqual({
      ip: '8.8.8.8',
      country: 'United States',
      countryCode: 'US',
      region: 'California',
      city: 'Mountain View',
      postalCode: '94043',
      latitude: 37.4056,
      longitude: -122.0775,
      timezone: 'America/Los_Angeles',
      asn: 'AS15169',
      org: 'Google LLC',
      isBogon: false,
    })
  })

  it('prefers the asn object some plans return', () => {
    expect(
      toIpGeoLocation('1.1.1.1', {
        country: 'AU',
        asn: {
          asn: 'AS13335',
          name: 'Cloudflare, Inc.',
          domain: 'cloudflare.com',
          type: 'hosting',
        },
      }),
    ).toEqual({
      ip: '1.1.1.1',
      country: 'Australia',
      countryCode: 'AU',
      asn: 'AS13335',
      org: 'Cloudflare, Inc.',
      isBogon: false,
    })
  })

  it('keeps an org with no ASN prefix as the organization', () => {
    expect(toIpGeoLocation('9.9.9.9', { org: 'Quad9' })).toEqual({
      ip: '9.9.9.9',
      org: 'Quad9',
      isBogon: false,
    })
  })

  it('reports the canonical address that was looked up, not the record echo', () => {
    expect(toIpGeoLocation('2001:db8::1', { ip: '2001:DB8:0::1' }).ip).toBe('2001:db8::1')
  })

  it('maps a bogon record to { ip, isBogon: true } only', () => {
    expect(toIpGeoLocation('10.0.0.1', { ip: '10.0.0.1', bogon: true, country: 'US' })).toEqual({
      ip: '10.0.0.1',
      isBogon: true,
    })
  })

  it('leaves out malformed fields instead of guessing', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        country: 'XX',
        city: '',
        region: 7,
        loc: '37.4',
        timezone: 'Nowhere/Land',
        org: '',
        postal: null,
      }),
    ).toEqual({ ip: '8.8.8.8', isBogon: false })
  })
})
