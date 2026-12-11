/**
 * Tests for `@molecule/app-storage-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorStorageProvider } from '../provider.js'
import type { CapacitorPreferencesPlugin } from '../types.js'

const createMemoryPreferences = (): CapacitorPreferencesPlugin & {
  store: Map<string, string>
  configure: ReturnType<typeof vi.fn>
} => {
  const store = new Map<string, string>()
  return {
    store,
    configure: vi.fn().mockResolvedValue(undefined),
    async get({ key }) {
      return { value: store.has(key) ? (store.get(key) ?? null) : null }
    },
    async set({ key, value }) {
      store.set(key, value)
    },
    async remove({ key }) {
      store.delete(key)
    },
    async clear() {
      store.clear()
    },
    async keys() {
      return { keys: [...store.keys()] }
    },
  }
}

describe('@molecule/app-storage-capacitor', () => {
  it('stores, reads, updates, lists, and removes JSON values with prefix and group', async () => {
    const plugin = createMemoryPreferences()
    const storage = createCapacitorStorageProvider({
      prefix: 'tricep_',
      group: 'com.tricepmail.app',
      plugin,
    })

    await storage.set('user', { id: 'u1', email: 'luke@example.com' })
    expect(plugin.configure).toHaveBeenCalledTimes(1)
    expect(plugin.configure).toHaveBeenCalledWith({ group: 'com.tricepmail.app' })
    expect(plugin.store.has('tricep_user')).toBe(true)

    expect(await storage.get<{ id: string; email: string }>('user')).toEqual({
      id: 'u1',
      email: 'luke@example.com',
    })
    expect(await storage.get('missing')).toBeNull()

    plugin.store.set('other_app_key', '"keep"')
    expect(await storage.keys()).toEqual(['user'])

    await storage.setMany!([
      ['theme', 'dark'],
      ['unread', 5],
    ])
    const many = await storage.getMany!(['theme', 'unread', 'missing'])
    expect(many.get('theme')).toBe('dark')
    expect(many.get('unread')).toBe(5)
    expect(many.get('missing')).toBeNull()

    await storage.removeMany!(['theme'])
    expect(await storage.get('theme')).toBeNull()

    await storage.clear()
    expect(await storage.keys()).toEqual([])
    expect(plugin.store.get('other_app_key')).toBe('"keep"')
  })

  it('applies custom StorageCodec before JSON serialization', async () => {
    const plugin = createMemoryPreferences()
    const storage = createCapacitorStorageProvider({
      plugin,
      codecs: [
        {
          matches: (key) => key === 'token',
          encode: (v) => String(v),
          decode: (raw) => raw,
        },
      ],
    })

    await storage.set('token', 'raw-jwt-value')
    expect(plugin.store.get('token')).toBe('raw-jwt-value')
    expect(await storage.get<string>('token')).toBe('raw-jwt-value')
  })

  it('returns null on corrupted JSON instead of throwing', async () => {
    const plugin = createMemoryPreferences()
    plugin.store.set('broken', '{not-json')
    const storage = createCapacitorStorageProvider({ plugin })
    expect(await storage.get('broken')).toBeNull()
  })
})
