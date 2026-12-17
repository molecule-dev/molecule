/**
 * V4 signed URLs against Google's own conformance vectors.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { rsaSha256Sign } from '../auth.js'
import { createV4SignedUrl, encodeObjectPath, rfc3986Encode } from '../signing.js'
import { keys, verifiesHex } from './helpers.js'
import { V4_CLIENT_EMAIL, V4_VECTORS } from './v4-vectors.js'

describe('createV4SignedUrl', () => {
  it('covers the conformance vectors it is checked against', () => {
    expect(V4_VECTORS.map((vector) => vector.description)).toEqual([
      'Simple GET',
      'Vary expiration and timestamp',
      'Vary bucket and object',
      'Forward Slashes should not be stripped',
      'List Objects',
      'Query Parameter Encoding',
      'Query Parameter Ordering',
      'Simple GET with non-default hostname',
    ])
  })

  it.each(V4_VECTORS)('matches Google conformance: $description', (vector) => {
    const signed = createV4SignedUrl({
      baseUrl: vector.origin,
      bucket: vector.bucket,
      objectName: vector.object,
      method: 'GET',
      clientEmail: V4_CLIENT_EMAIL,
      expiresInSeconds: vector.expiration,
      now: new Date(vector.timestamp),
      queryParameters: vector.queryParameters,
      sign: (stringToSign) => rsaSha256Sign(keys.privateKey, stringToSign),
    })

    expect(signed.canonicalRequest).toBe(vector.expectedCanonicalRequest)
    expect(signed.stringToSign).toBe(vector.expectedStringToSign)
    const [unsigned, signature] = signed.url.split('&X-Goog-Signature=')
    expect(unsigned).toBe(vector.expectedUrlWithoutSignature)
    expect(signature).toMatch(/^[0-9a-f]{512}$/)
    expect(verifiesHex(signed.stringToSign, signature)).toBe(true)
  })

  it('drops the milliseconds of the signing time', () => {
    const signed = createV4SignedUrl({
      baseUrl: 'https://storage.googleapis.com',
      bucket: 'b',
      objectName: 'o',
      method: 'GET',
      clientEmail: V4_CLIENT_EMAIL,
      expiresInSeconds: 60,
      now: new Date('2026-12-17T18:20:05.987Z'),
      sign: () => Buffer.from('00', 'hex'),
    })
    expect(signed.url).toContain('X-Goog-Date=20261217T182005Z')
    expect(signed.stringToSign.split('\n').slice(1, 3)).toEqual([
      '20261217T182005Z',
      '20261217/auto/storage/goog4_request',
    ])
  })
})

describe('encoding', () => {
  it("percent-encodes the characters encodeURIComponent leaves alone (!'()*)", () => {
    expect(rfc3986Encode("a!b'c(d)e*f ~-._")).toBe('a%21b%27c%28d%29e%2Af%20~-._')
  })

  it('keeps the slashes of an object path and encodes each segment', () => {
    expect(encodeObjectPath('backups/a b/c&d')).toBe('backups/a%20b/c%26d')
  })
})
