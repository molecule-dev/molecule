import { afterEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/app-bond'

import { LocalBlobError } from '../errors.js'
import {
  destroyLocalBlobStore,
  getProvider,
  hasProvider,
  openLocalBlobStore,
  setProvider,
} from '../provider.js'
import type { LocalBlobStore, LocalBlobStoreProvider } from '../types.js'

afterEach(() => {
  unbond('local-blob-store')
})

describe('@molecule/app-local-blob-store provider bond', () => {
  it('throws LocalBlobError("unavailable") when no provider is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(() => getProvider()).toThrowError(LocalBlobError)
    try {
      getProvider()
    } catch (error) {
      expect((error as LocalBlobError).code).toBe('unavailable')
    }
  })

  it('delegates open and destroy through the bonded provider', async () => {
    const fakeStore = { name: 'acct-1' } as unknown as LocalBlobStore
    const open = vi.fn(async () => fakeStore)
    const destroy = vi.fn(async () => undefined)
    const provider: LocalBlobStoreProvider = { open, destroy }

    setProvider(provider)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(await openLocalBlobStore({ name: 'acct-1' })).toBe(fakeStore)
    expect(open).toHaveBeenCalledWith({ name: 'acct-1' })

    await destroyLocalBlobStore('acct-1')
    expect(destroy).toHaveBeenCalledWith('acct-1')
  })
})
