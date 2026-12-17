/**
 * Tests for SharedKey and service SAS signing. The expected strings-to-sign are spelled out
 * line by line from Azure's documented formats, so a canonicalization change fails here even if
 * both sides of the HMAC would still agree with each other.
 */
import { describe, expect, it } from 'vitest'

import {
  AZURE_STORAGE_API_VERSION,
  blobSasStringToSign,
  buildBlobSasQuery,
  sharedKeyStringToSign,
  signSharedKey,
} from '../signing.js'
import { ACCOUNT, hmac, KEY } from './helpers.js'

const DATE = 'Thu, 17 Dec 2026 10:00:00 GMT'

describe('sharedKeyStringToSign', () => {
  it('builds the Blob service string: standard headers, sorted x-ms-* headers, canonical resource', () => {
    const url = new URL(
      `https://${ACCOUNT}.blob.core.windows.net/uploads/a%20b/file.txt?comp=block&blockid=YmxvY2stMDAwMDAw`,
    )
    const result = sharedKeyStringToSign(ACCOUNT, {
      method: 'put',
      url,
      headers: {
        'x-ms-version': '2023-11-03',
        'x-ms-date': DATE,
        'x-ms-blob-type': 'BlockBlob',
        'content-type': 'application/xml',
      },
      contentLength: 5,
    })
    expect(result).toBe(
      [
        'PUT',
        '', // Content-Encoding
        '', // Content-Language
        '5', // Content-Length
        '', // Content-MD5
        'application/xml', // Content-Type
        '', // Date (x-ms-date is sent instead)
        '', // If-Modified-Since
        '', // If-Match
        '', // If-None-Match
        '', // If-Unmodified-Since
        '', // Range
        'x-ms-blob-type:BlockBlob',
        `x-ms-date:${DATE}`,
        'x-ms-version:2023-11-03',
        `/${ACCOUNT}/uploads/a%20b/file.txt`,
        'blockid:YmxvY2stMDAwMDAw',
        'comp:block',
      ].join('\n'),
    )
  })

  it('leaves Content-Length empty for a bodiless request and ends with the bare resource', () => {
    const result = sharedKeyStringToSign(ACCOUNT, {
      method: 'GET',
      url: new URL(`https://${ACCOUNT}.blob.core.windows.net/uploads/x`),
      headers: { 'x-ms-date': DATE, 'x-ms-version': '2023-11-03' },
      contentLength: 0,
    })
    expect(result).toBe(
      `GET\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:${DATE}\nx-ms-version:2023-11-03\n/${ACCOUNT}/uploads/x`,
    )
  })

  it('decodes query values, lower-cases and sorts names, and joins repeated values', () => {
    const result = sharedKeyStringToSign(ACCOUNT, {
      method: 'GET',
      url: new URL(
        `https://${ACCOUNT}.blob.core.windows.net/c?Restype=container&b=2&b=1&blockid=a%2Bb%3D`,
      ),
      headers: {},
      contentLength: 0,
    })
    expect(result.endsWith(`/${ACCOUNT}/c\nb:1,2\nblockid:a+b=\nrestype:container`)).toBe(true)
  })

  it('names the account twice for a path-style (Azurite) endpoint', () => {
    const result = sharedKeyStringToSign('devstoreaccount1', {
      method: 'HEAD',
      url: new URL('http://127.0.0.1:10000/devstoreaccount1/uploads?restype=container'),
      headers: {},
      contentLength: 0,
    })
    expect(result.endsWith('\n/devstoreaccount1/devstoreaccount1/uploads\nrestype:container')).toBe(
      true,
    )
  })

  it('reads standard headers it signs (Range, If-None-Match) from the lower-case header map', () => {
    const result = sharedKeyStringToSign(ACCOUNT, {
      method: 'GET',
      url: new URL(`https://${ACCOUNT}.blob.core.windows.net/c/x`),
      headers: { range: 'bytes=0-9', 'if-none-match': '*' },
      contentLength: 0,
    })
    expect(result.split('\n').slice(0, 12)).toEqual([
      'GET',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '*',
      '',
      'bytes=0-9',
    ])
  })
})

describe('signSharedKey', () => {
  it('returns SharedKey <account>:<HMAC-SHA256 of the string-to-sign under the decoded key>', () => {
    const request = {
      method: 'DELETE',
      url: new URL(`https://${ACCOUNT}.blob.core.windows.net/uploads/x`),
      headers: { 'x-ms-date': DATE, 'x-ms-version': AZURE_STORAGE_API_VERSION },
      contentLength: 0,
    }
    const expected = hmac(KEY, sharedKeyStringToSign(ACCOUNT, request))
    expect(signSharedKey({ accountName: ACCOUNT, accountKey: KEY }, request)).toBe(
      `SharedKey ${ACCOUNT}:${expected}`,
    )
  })
})

describe('blob service SAS', () => {
  const input = {
    container: 'uploads',
    blobName: 'docs/0f8fad5b-d9cb-469f-a165-70867728950e',
    permissions: 'r',
    expiresOn: new Date('2026-12-17T10:15:00.123Z'),
    protocol: 'https' as const,
    contentDisposition: 'attachment; filename="a b.pdf"',
    contentType: 'application/octet-stream',
  }

  it('builds the 2020-12-06+ string-to-sign with the response-header overrides last', () => {
    expect(blobSasStringToSign(ACCOUNT, input)).toBe(
      [
        'r', // sp
        '', // st
        '2026-12-17T10:15:00Z', // se, to the second
        `/blob/${ACCOUNT}/uploads/docs/0f8fad5b-d9cb-469f-a165-70867728950e`,
        '', // si
        '', // sip
        'https', // spr
        '2023-11-03', // sv
        'b', // sr
        '', // snapshot time
        '', // encryption scope
        '', // rscc
        'attachment; filename="a b.pdf"', // rscd
        '', // rsce
        '', // rscl
        'application/octet-stream', // rsct
      ].join('\n'),
    )
  })

  it('signs the query and percent-encodes every value (no + for spaces)', () => {
    const query = buildBlobSasQuery({ accountName: ACCOUNT, accountKey: KEY }, input)
    expect(query).not.toContain('+')
    expect(query).toContain('rscd=attachment%3B%20filename%3D%22a%20b.pdf%22')
    const params = new URLSearchParams(query)
    expect(Object.fromEntries(params)).toEqual({
      sv: '2023-11-03',
      se: '2026-12-17T10:15:00Z',
      sr: 'b',
      sp: 'r',
      spr: 'https',
      rscd: 'attachment; filename="a b.pdf"',
      rsct: 'application/octet-stream',
      sig: hmac(KEY, blobSasStringToSign(ACCOUNT, input)),
    })
  })

  it('carries a start time when given and leaves out empty fields', () => {
    const query = buildBlobSasQuery(
      { accountName: ACCOUNT, accountKey: KEY },
      {
        container: 'uploads',
        blobName: 'x',
        permissions: 'r',
        startsOn: new Date('2026-12-17T09:55:00Z'),
        expiresOn: new Date('2026-12-17T10:15:00Z'),
      },
    )
    const params = new URLSearchParams(query)
    expect(params.get('st')).toBe('2026-12-17T09:55:00Z')
    expect(params.has('spr')).toBe(false)
    expect(params.has('rscd')).toBe(false)
    expect(params.has('rsct')).toBe(false)
  })
})
