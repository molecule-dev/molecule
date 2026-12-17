import { describe, expect, it } from 'vitest'

import { envelopeEndpoint, parseDsn } from '../dsn.js'
import { DSN, ENDPOINT, withSecret } from './helpers.js'

describe('parseDsn', () => {
  it('parses a standard sentry.io DSN', () => {
    expect(parseDsn(DSN)).toEqual({
      protocol: 'https',
      publicKey: 'abc123def456',
      host: 'o42.ingest.sentry.io',
      path: '',
      projectId: '4505',
      hasSecretKey: false,
    })
  })

  it('keeps a port and a path prefix (self-hosted behind a proxy)', () => {
    expect(parseDsn('http://key1@sentry.local:9000/sentry/relay/7')).toEqual({
      protocol: 'http',
      publicKey: 'key1',
      host: 'sentry.local:9000',
      path: '/sentry/relay',
      projectId: '7',
      hasSecretKey: false,
    })
  })

  it('trims surrounding whitespace (env files often carry a trailing newline)', () => {
    expect(parseDsn(`  ${DSN}\n`)?.projectId).toBe('4505')
  })

  it('flags a legacy secret key without exposing it', () => {
    const parsed = parseDsn(withSecret('https://pub@o1.ingest.sentry.io/1'))
    expect(parsed?.hasSecretKey).toBe(true)
    expect(JSON.stringify(parsed)).not.toContain('shh')
  })

  it.each([
    ['empty', ''],
    ['not a URL', 'not a dsn'],
    ['unsupported protocol', 'ftp://key@o1.ingest.sentry.io/1'],
    ['missing public key', 'https://o1.ingest.sentry.io/1'],
    ['missing project id', 'https://key@o1.ingest.sentry.io/'],
    ['non-numeric project id', 'https://key@o1.ingest.sentry.io/my-project'],
    ['non-alphanumeric key', 'https://ke%20y@o1.ingest.sentry.io/1'],
  ])('rejects %s', (_label, dsn) => {
    expect(parseDsn(dsn)).toBeNull()
  })
})

describe('envelopeEndpoint', () => {
  it('builds the envelope URL with key and protocol version in the query', () => {
    const parsed = parseDsn(DSN)
    expect(parsed).not.toBeNull()
    expect(envelopeEndpoint(parsed!)).toBe(ENDPOINT)
  })

  it('keeps the port and path prefix and never includes a secret key', () => {
    const parsed = parseDsn(withSecret('https://key1@sentry.local:9000/sentry/7'))
    expect(parsed?.hasSecretKey).toBe(true)
    expect(envelopeEndpoint(parsed!)).toBe(
      'https://sentry.local:9000/sentry/api/7/envelope/?sentry_key=key1&sentry_version=7',
    )
  })
})
