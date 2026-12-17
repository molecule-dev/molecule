/**
 * Tests for reading edge-proxy location headers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { extractGeoFromHeaders } from '../headers.js'

/**
 * Encodes text as UTF-8 and reads the bytes back one character per byte, the
 * way Node and Fetch read a non-ASCII header value.
 * @param text - The original text.
 * @returns The text as a header parser sees it.
 */
const asHeaderBytes = (text: string): string =>
  String.fromCharCode(...new TextEncoder().encode(text))

const cloudflare = {
  'cf-connecting-ip': '8.8.8.8',
  'cf-ipcountry': 'US',
  'cf-ipcity': 'Mountain View',
  'cf-region': 'California',
  'cf-region-code': 'CA',
  'cf-postal-code': '94043',
  'cf-iplatitude': '37.4056',
  'cf-iplongitude': '-122.0775',
  'cf-timezone': 'America/Los_Angeles',
}

const vercel = {
  'x-vercel-forwarded-for': '1.1.1.1, 10.0.0.1',
  'x-vercel-ip-country': 'AU',
  'x-vercel-ip-country-region': 'NSW',
  'x-vercel-ip-city': 'S%C3%A3o%20Paulo',
  'x-vercel-ip-postal-code': '2000',
  'x-vercel-ip-latitude': '-33.8688',
  'x-vercel-ip-longitude': '151.2093',
  'x-vercel-ip-timezone': 'Australia/Sydney',
}

describe('extractGeoFromHeaders', () => {
  it('reads every Cloudflare header from a Node-style record', () => {
    expect(extractGeoFromHeaders(cloudflare)).toEqual({
      ip: '8.8.8.8',
      country: 'United States',
      countryCode: 'US',
      region: 'California',
      city: 'Mountain View',
      postalCode: '94043',
      latitude: 37.4056,
      longitude: -122.0775,
      timezone: 'America/Los_Angeles',
    })
  })

  it('reads a Fetch API Headers object', () => {
    const headers = new Headers({ 'CF-Connecting-IP': '8.8.8.8', 'CF-IPCountry': 'us' })
    expect(extractGeoFromHeaders(headers)).toEqual({
      ip: '8.8.8.8',
      country: 'United States',
      countryCode: 'US',
    })
  })

  it('matches header names case-insensitively in a hand-built record', () => {
    expect(extractGeoFromHeaders({ 'CF-IPCountry': 'DE' })).toEqual({
      country: 'Germany',
      countryCode: 'DE',
    })
  })

  it('takes the first value of a repeated header', () => {
    expect(extractGeoFromHeaders({ 'fly-client-ip': ['9.9.9.9', '10.0.0.1'] })).toEqual({
      ip: '9.9.9.9',
    })
  })

  it('falls back to the region code when Cloudflare sends no region name', () => {
    expect(extractGeoFromHeaders({ 'cf-region-code': 'TX' })).toEqual({ region: 'TX' })
  })

  it('reads Vercel headers, decoding the percent-encoded city and taking the first forwarded IP', () => {
    expect(extractGeoFromHeaders(vercel)).toEqual({
      ip: '1.1.1.1',
      country: 'Australia',
      countryCode: 'AU',
      region: 'NSW',
      city: 'São Paulo',
      postalCode: '2000',
      latitude: -33.8688,
      longitude: 151.2093,
      timezone: 'Australia/Sydney',
    })
  })

  it('repairs a UTF-8 city name the header parser read as Latin-1', () => {
    expect(extractGeoFromHeaders({ 'cf-ipcity': asHeaderBytes('Zürich') })).toEqual({
      city: 'Zürich',
    })
    expect(extractGeoFromHeaders({ 'cf-ipcity': asHeaderBytes('東京') })).toEqual({ city: '東京' })
  })

  it('keeps real Latin-1 text and a malformed percent escape as sent', () => {
    expect(extractGeoFromHeaders({ 'cf-ipcity': 'Zürich' })).toEqual({ city: 'Zürich' })
    expect(extractGeoFromHeaders({ 'x-vercel-ip-city': '100%25 %ZZ' })).toEqual({
      city: '100%25 %ZZ',
    })
  })

  it('reads only the client IP from Fly.io', () => {
    expect(extractGeoFromHeaders({ 'fly-client-ip': '2001:4860:4860:0::8888' })).toEqual({
      ip: '2001:4860:4860::8888',
    })
  })

  it('prefers the outermost edge: Cloudflare in front of Fly', () => {
    expect(
      extractGeoFromHeaders({
        'cf-connecting-ip': '8.8.8.8',
        'cf-ipcountry': 'US',
        'fly-client-ip': '172.70.1.1',
      }),
    ).toEqual({ ip: '8.8.8.8', country: 'United States', countryCode: 'US' })
  })

  it("takes location from one edge only, even when that edge's values are unusable", () => {
    // Behind Cloudflare → Vercel, Vercel's location describes Cloudflare's edge.
    expect(extractGeoFromHeaders({ 'cf-ipcountry': 'T1', ...vercel })).toEqual({ ip: '1.1.1.1' })
  })

  it('reads only the edges named in options.sources', () => {
    const headers = { ...cloudflare, 'fly-client-ip': '9.9.9.9' }
    expect(extractGeoFromHeaders(headers, { sources: ['fly'] })).toEqual({ ip: '9.9.9.9' })
    expect(extractGeoFromHeaders(headers, { sources: [] })).toBeNull()
    expect(extractGeoFromHeaders(vercel, { sources: ['cloudflare', 'fly'] })).toBeNull()
  })

  it('canonicalizes the client IP and skips one that is not an address', () => {
    expect(extractGeoFromHeaders({ 'cf-connecting-ip': '::ffff:8.8.8.8' })).toEqual({
      ip: '8.8.8.8',
    })
    expect(
      extractGeoFromHeaders({ 'cf-connecting-ip': '8.8.8.8:443', 'fly-client-ip': '9.9.9.9' }),
    ).toEqual({ ip: '9.9.9.9' })
  })

  it('drops invalid values: unknown or Tor country, bad coordinates, unknown time zone', () => {
    expect(
      extractGeoFromHeaders({
        'cf-ipcountry': 'XX',
        'cf-iplatitude': '95',
        'cf-iplongitude': '10',
        'cf-timezone': 'Not/AZone',
      }),
    ).toBeNull()
  })

  it('returns null when no recognized header is present', () => {
    expect(extractGeoFromHeaders({})).toBeNull()
    expect(extractGeoFromHeaders(new Headers({ 'x-forwarded-for': '8.8.8.8' }))).toBeNull()
  })

  it('never reads inherited properties of a record', () => {
    const headers = Object.create({ 'cf-ipcountry': 'US' }) as Record<string, string>
    expect(extractGeoFromHeaders(headers)).toBeNull()
  })
})
