import { afterEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/app-bond'

import { LocalDbError } from '../errors.js'
import {
  destroyLocalDatabase,
  estimateLocalStorage,
  getProvider,
  hasProvider,
  openLocalDatabase,
  requestLocalPersistence,
  setProvider,
} from '../provider.js'
import type { LocalDatabase, LocalDatabaseProvider } from '../types.js'

afterEach(() => {
  unbond('local-database')
})

describe('@molecule/app-local-database provider bond', () => {
  it('throws LocalDbError("unavailable") when no provider is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(() => getProvider()).toThrowError(LocalDbError)
    try {
      getProvider()
    } catch (error) {
      expect((error as LocalDbError).code).toBe('unavailable')
    }
  })

  it('delegates open/destroy and falls back cleanly when optional methods are omitted', async () => {
    const fakeDb = { name: 'acct-1' } as unknown as LocalDatabase
    const open = vi.fn(async () => fakeDb)
    const destroy = vi.fn(async () => undefined)
    const provider: LocalDatabaseProvider = { open, destroy }

    setProvider(provider)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)

    expect(await openLocalDatabase({ name: 'acct-1' })).toBe(fakeDb)
    expect(open).toHaveBeenCalledWith({ name: 'acct-1' })

    await destroyLocalDatabase('acct-1')
    expect(destroy).toHaveBeenCalledWith('acct-1')

    expect(await estimateLocalStorage()).toEqual({ supported: false })
    expect(await requestLocalPersistence()).toEqual({ supported: false, persisted: false })
  })

  it('forwards estimate() and requestPersistence() when implemented by the provider', async () => {
    setProvider({
      open: async () => ({ name: 'x' }) as unknown as LocalDatabase,
      destroy: async () => undefined,
      estimate: async () => ({ supported: true, usage: 1024, quota: 10_000, persisted: true }),
      requestPersistence: async () => ({ supported: true, persisted: true }),
    })

    expect(await estimateLocalStorage()).toEqual({
      supported: true,
      usage: 1024,
      quota: 10_000,
      persisted: true,
    })
    expect(await requestLocalPersistence()).toEqual({ supported: true, persisted: true })
  })
})
