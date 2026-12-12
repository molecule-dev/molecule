import { describe, expect, it } from 'vitest'

import { LocalDbError } from '@molecule/app-local-database'

import { databaseNamesFor, storageKey, validateNamespace } from '../names.js'
import { createProvider } from '../provider.js'

describe('sqlite-wasm naming', () => {
  it('defaults createProvider() namespace to "molecule" when omitted and still rejects explicit invalid values', () => {
    const provider = createProvider()
    expect(typeof provider.open).toBe('function')
    expect(typeof provider.destroy).toBe('function')
    expect(typeof provider.probe).toBe('function')
    expect(() => createProvider({})).not.toThrow()
    expect(() => createProvider({ namespace: '' })).toThrow(LocalDbError)
    expect(() => createProvider({ namespace: 'bad/namespace' })).toThrow(LocalDbError)
  })

  it('validates required namespace format', () => {
    expect(validateNamespace('myapp')).toBe('myapp')
    expect(validateNamespace('  app_1-prod  ')).toBe('app_1-prod')
    expect(() => validateNamespace('')).toThrow(LocalDbError)
    expect(() => validateNamespace('   ')).toThrow(LocalDbError)
    expect(() => validateNamespace('Bad/Namespace')).toThrow(LocalDbError)
    expect(() => validateNamespace('bad:ns')).toThrow(LocalDbError)
  })

  it('keeps safe lowercase names unchanged and hex-encodes uppercase or x-prefixed names', () => {
    expect(storageKey('user_123-a')).toBe('user_123-a')
    expect(storageKey('UserA')).toMatch(/^x-[0-9a-f]+$/)
    expect(storageKey('UserA')).not.toBe(storageKey('usera'))
    expect(storageKey('x-already')).toMatch(/^x-[0-9a-f]+$/)
    expect(() => storageKey('')).toThrow(LocalDbError)
    expect(() => storageKey('a'.repeat(101))).toThrow(LocalDbError)
  })

  it('derives consistent OPFS, IndexedDB, lock, and channel names under <namespace>/<key>', () => {
    const names = databaseNamesFor('tricepmail', 'user-42')
    expect(names.key).toBe('user-42')
    expect(names.opfsRoot).toBe('tricepmail')
    expect(names.opfsSqliteDir).toBe('/tricepmail/user-42/sqlite')
    expect(names.opfsVfs).toBe('sahpool-tricepmail-user-42')
    expect(names.idbSqlite).toBe('tricepmail:user-42:sqlite')
    expect(names.ownerLock).toBe('tricepmail:user-42:owner')
    expect(names.control).toBe('tricepmail:user-42:control')
    expect(names.clientLock('c1')).toBe('tricepmail:user-42:client:c1')
    expect(names.channel('c1')).toBe('tricepmail:user-42:client:c1')
  })
})
