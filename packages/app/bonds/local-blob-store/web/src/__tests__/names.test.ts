import { describe, expect, it } from 'vitest'

import { LocalBlobError } from '@molecule/app-local-blob-store'

import { blobNamesFor, blobPath, storageKey, validateNamespace } from '../names.js'
import { createProvider } from '../provider.js'

describe('@molecule/app-local-blob-store-web naming', () => {
  it('defaults createProvider() namespace to "molecule" when omitted and still rejects explicit invalid values', () => {
    const provider = createProvider()
    expect(typeof provider.open).toBe('function')
    expect(typeof provider.destroy).toBe('function')
    expect(() => createProvider({})).not.toThrow()
    expect(() => createProvider({ namespace: '' })).toThrowError(LocalBlobError)
    expect(() => createProvider({ namespace: 'bad/slash' })).toThrowError(LocalBlobError)
  })

  it('requires a non-empty safe namespace', () => {
    expect(validateNamespace('tricepmail')).toBe('tricepmail')
    expect(() => validateNamespace('')).toThrowError(LocalBlobError)
    expect(() => validateNamespace('bad/slash')).toThrowError(LocalBlobError)
  })

  it('encodes case-sensitive and punctuation names safely for Safari OPFS', () => {
    expect(storageKey('user_123')).toBe('user_123')
    expect(storageKey('User_123')).toMatch(/^x-/)
    expect(storageKey('User_123')).not.toBe(storageKey('user_123'))
    expect(storageKey('x-literal')).toMatch(/^x-/)
    expect(() => storageKey('')).toThrowError(LocalBlobError)
  })

  it('shards blob keys across 2-hex-character directories and enforces 100-byte UTF-8 cap', () => {
    const first = blobPath('sha256-abc123')
    expect(first.shard).toMatch(/^[0-9a-f]{2}$/)
    expect(first.file).toBe('k-sha256-abc123')

    // Case-distinct keys never collide
    expect(blobPath('Abc').file).not.toBe(blobPath('abc').file)
    expect(blobPath('x-prefixed').file).toMatch(/^x-/)

    // UTF-8 byte cap: 100 ASCII bytes OK, 101 bytes rejected, 34 3-byte chars (102 bytes) rejected
    expect(blobPath('a'.repeat(100)).file).toBe(`x-${'61'.repeat(100)}`)
    expect(() => blobPath('a'.repeat(101))).toThrowError(LocalBlobError)
    expect(() => blobPath('é'.repeat(51))).toThrowError(LocalBlobError)
    expect(() => blobPath('')).toThrowError(LocalBlobError)
  })

  it('derives OPFS and IndexedDB names under the shared account directory layout', () => {
    expect(blobNamesFor('myapp', 'acct-1')).toEqual({
      key: 'acct-1',
      opfsRoot: 'myapp',
      opfsBlobDir: 'myapp/acct-1/blobs',
      idbBlobs: 'myapp:acct-1:blobs',
    })
  })
})
