/**
 * Tests for connection-string parsing, env-driven configuration and configuration validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AZURE_BLOB_DEFAULT_BLOCK_SIZE_BYTES,
  AZURE_BLOB_DEFAULT_REQUEST_TIMEOUT_MS,
  AZURE_BLOB_MAX_BLOCK_SIZE_BYTES,
  AZURE_STORAGE_DEFAULT_BASE_URL,
  configFromEnv,
  defaultBaseUrl,
  parseConnectionString,
  resolveConfig,
  validateKeyPrefix,
} from '../config.js'
import { ACCOUNT, CONTAINER, KEY } from './helpers.js'

const ENV_KEYS = [
  'AZURE_STORAGE_CONNECTION_STRING',
  'AZURE_STORAGE_ACCOUNT_NAME',
  'AZURE_STORAGE_ACCOUNT_KEY',
  'AZURE_STORAGE_CONTAINER',
  'AZURE_STORAGE_BASE_URL',
] as const

describe('defaultBaseUrl', () => {
  it('fills the exported public-cloud template', () => {
    expect(AZURE_STORAGE_DEFAULT_BASE_URL).toBe('https://{account}.blob.core.windows.net')
    expect(defaultBaseUrl('myacct')).toBe('https://myacct.blob.core.windows.net')
  })

  it('honours a sovereign-cloud suffix and protocol', () => {
    expect(defaultBaseUrl('myacct', 'core.chinacloudapi.cn')).toBe(
      'https://myacct.blob.core.chinacloudapi.cn',
    )
    expect(defaultBaseUrl('myacct', 'core.windows.net', 'http')).toBe(
      'http://myacct.blob.core.windows.net',
    )
  })
})

describe('parseConnectionString', () => {
  it('reads every supported field, keeping the base64 padding of AccountKey', () => {
    expect(
      parseConnectionString(
        `DefaultEndpointsProtocol=https;AccountName=${ACCOUNT};AccountKey=abc+/def==;EndpointSuffix=core.windows.net;BlobEndpoint=https://cdn.example.com/;`,
      ),
    ).toEqual({
      defaultEndpointsProtocol: 'https',
      accountName: ACCOUNT,
      accountKey: 'abc+/def==',
      endpointSuffix: 'core.windows.net',
      blobEndpoint: 'https://cdn.example.com/',
    })
  })

  it('matches keys case-insensitively, trims, and ignores unknown or malformed parts', () => {
    expect(
      parseConnectionString(
        ' accountname = a1b2c3 ; FOO=bar; junk ; =x; AccountKey= ;UseDevelopmentStorage=TRUE',
      ),
    ).toEqual({ accountName: 'a1b2c3', useDevelopmentStorage: true })
  })

  it('records a SharedAccessSignature without treating it as a key', () => {
    expect(
      parseConnectionString(
        'BlobEndpoint=https://a.blob.core.windows.net;SharedAccessSignature=sv=2023-11-03&sig=x%3D',
      ),
    ).toEqual({
      blobEndpoint: 'https://a.blob.core.windows.net',
      sharedAccessSignature: 'sv=2023-11-03&sig=x%3D',
    })
  })
})

describe('configFromEnv', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    for (const key of ENV_KEYS) vi.stubEnv(key, undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reads the explicit account variables', () => {
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', ACCOUNT)
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', KEY)
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(configFromEnv()).toEqual({ accountName: ACCOUNT, accountKey: KEY, container: CONTAINER })
  })

  it('prefers the connection string and derives the endpoint from its suffix', () => {
    vi.stubEnv(
      'AZURE_STORAGE_CONNECTION_STRING',
      `DefaultEndpointsProtocol=https;AccountName=fromcs;AccountKey=${KEY};EndpointSuffix=core.usgovcloudapi.net`,
    )
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'ignored')
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(configFromEnv()).toEqual({
      accountName: 'fromcs',
      accountKey: KEY,
      container: CONTAINER,
      baseUrl: 'https://fromcs.blob.core.usgovcloudapi.net',
    })
  })

  it("uses the connection string's BlobEndpoint, and AZURE_STORAGE_BASE_URL over it", () => {
    vi.stubEnv(
      'AZURE_STORAGE_CONNECTION_STRING',
      `AccountName=devstoreaccount1;AccountKey=${KEY};BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1`,
    )
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(configFromEnv().baseUrl).toBe('http://127.0.0.1:10000/devstoreaccount1')
    vi.stubEnv('AZURE_STORAGE_BASE_URL', 'http://azurite:10000/devstoreaccount1')
    expect(configFromEnv().baseUrl).toBe('http://azurite:10000/devstoreaccount1')
  })

  it('lets explicit variables fill what the connection string lacks', () => {
    vi.stubEnv(
      'AZURE_STORAGE_CONNECTION_STRING',
      'BlobEndpoint=https://myacct.blob.core.windows.net;SharedAccessSignature=sv=x',
    )
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', ACCOUNT)
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', KEY)
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(configFromEnv()).toEqual({
      accountName: ACCOUNT,
      accountKey: KEY,
      container: CONTAINER,
      baseUrl: 'https://myacct.blob.core.windows.net',
    })
  })

  it('reads the environment on every call (late secret resolution)', () => {
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'first')
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', KEY)
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(configFromEnv().accountName).toBe('first')
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'second')
    expect(configFromEnv().accountName).toBe('second')
  })

  it.each([
    ['AZURE_STORAGE_ACCOUNT_NAME', {}],
    ['AZURE_STORAGE_ACCOUNT_KEY', { AZURE_STORAGE_ACCOUNT_NAME: ACCOUNT }],
    [
      'AZURE_STORAGE_CONTAINER',
      { AZURE_STORAGE_ACCOUNT_NAME: ACCOUNT, AZURE_STORAGE_ACCOUNT_KEY: KEY },
    ],
  ] as const)('throws configNotConfiguredError naming %s when it is missing', (key, present) => {
    for (const [name, value] of Object.entries(present)) vi.stubEnv(name, value)
    let thrown: unknown
    try {
      configFromEnv()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toContain(`${key} is not set`)
  })

  it('names the AccountKey gap of a SAS-only connection string', () => {
    vi.stubEnv(
      'AZURE_STORAGE_CONNECTION_STRING',
      `AccountName=${ACCOUNT};SharedAccessSignature=sv=2023-11-03&sig=x`,
    )
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    expect(() => configFromEnv()).toThrow(
      /AZURE_STORAGE_ACCOUNT_KEY is not set.*SharedAccessSignature but no AccountKey/,
    )
  })

  it('refuses UseDevelopmentStorage=true with the fix', () => {
    vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', 'UseDevelopmentStorage=true')
    expect(() => configFromEnv()).toThrow(/paste Azurite's full connection string/)
  })
})

describe('validateKeyPrefix', () => {
  it.each(['', 'backups/', 'a/b/', 'nightly-', 'tenant.1/files/'])('accepts %j', (prefix) => {
    expect(validateKeyPrefix(prefix)).toBe(prefix)
  })

  it.each([
    ['../', /"\." or "\.\."/],
    ['a/../b/', /"\." or "\.\."/],
    ['./', /"\." or "\.\."/],
    ['a//', /empty/],
    ['/abs/', /start with "\/"/],
    ['a\\b/', /backslash/],
    ['a\nb/', /control character/],
    ['..', /"\." or "\.\."/],
    ['x'.repeat(989), /at most 988 characters/],
  ])('rejects %j', (prefix, message) => {
    expect(() => validateKeyPrefix(prefix)).toThrow(message)
  })
})

describe('resolveConfig', () => {
  const base = { accountName: ACCOUNT, accountKey: KEY, container: CONTAINER }

  it('fills defaults and normalizes the endpoint', () => {
    expect(resolveConfig(base)).toEqual({
      credentials: { accountName: ACCOUNT, accountKey: KEY },
      container: CONTAINER,
      baseUrl: `https://${ACCOUNT}.blob.core.windows.net`,
      keyPrefix: '',
      blockSizeBytes: AZURE_BLOB_DEFAULT_BLOCK_SIZE_BYTES,
      requestTimeoutMs: AZURE_BLOB_DEFAULT_REQUEST_TIMEOUT_MS,
    })
    expect(
      resolveConfig({
        ...base,
        baseUrl: ' http://127.0.0.1:10000/devstoreaccount1/ ',
        accessTier: 'Cool',
      }),
    ).toMatchObject({ baseUrl: 'http://127.0.0.1:10000/devstoreaccount1', accessTier: 'Cool' })
  })

  it.each([
    [{ accountName: 'My-Account' }, /account name "My-Account" is invalid/],
    [{ accountName: 'ab' }, /account name "ab" is invalid/],
    [{ accountKey: 'not base64!' }, /not valid base64/],
    [{ accountKey: 'abc' }, /not valid base64/],
    [{ container: 'Uploads' }, /container name "Uploads" is invalid/],
    [{ container: 'up--loads' }, /container name "up--loads" is invalid/],
    [{ container: '-uploads' }, /container name "-uploads" is invalid/],
    [{ container: 'ab' }, /container name "ab" is invalid/],
    [{ baseUrl: 'not a url' }, /is not a valid URL/],
    [{ baseUrl: 'ftp://example.com' }, /must use https:\/\/ or http:\/\//],
    [{ baseUrl: 'https://example.com/?sv=1' }, /bare blob endpoint/],
    [{ baseUrl: 'https://' + 'user:pw' + '@example.com' }, /bare blob endpoint/],
    [{ blockSizeBytes: 0 }, /blockSizeBytes must be a whole number/],
    [{ blockSizeBytes: 1.5 }, /blockSizeBytes must be a whole number/],
    [
      { blockSizeBytes: AZURE_BLOB_MAX_BLOCK_SIZE_BYTES + 1 },
      /blockSizeBytes must be a whole number/,
    ],
    [{ requestTimeoutMs: 0 }, /requestTimeoutMs must be a positive number/],
    [{ requestTimeoutMs: Number.NaN }, /requestTimeoutMs must be a positive number/],
    [{ keyPrefix: '../' }, /keyPrefix/],
  ])('rejects %j', (override, message) => {
    expect(() => resolveConfig({ ...base, ...override })).toThrow(message)
  })

  it('rejects an unknown access tier', () => {
    expect(() => resolveConfig({ ...base, accessTier: 'Frozen' as unknown as 'Hot' })).toThrow(
      /accessTier must be/,
    )
  })

  it('never echoes the account key in its error', () => {
    const secret = 'c2VjcmV0LWtleQ=!'
    expect(() => resolveConfig({ ...base, accountKey: secret })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(secret) }),
    )
  })
})
