import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createLazyStore, createStore, getProvider, setProvider } from '../provider.js'
import { createSimpleStateProvider } from '../simple-provider.js'
import type { StateProvider, StoreConfig } from '../types.js'

describe('State Provider', () => {
  beforeEach(() => {
    // Reset provider between tests
    setProvider(null as unknown as StateProvider)
  })

  describe('setProvider / getProvider', () => {
    it('should throw when no provider has been set', () => {
      expect(() => getProvider()).toThrow(/No provider set/)
    })

    it('should return the custom provider after setting it', () => {
      const mockProvider: StateProvider = {
        createStore: vi.fn(),
      }

      setProvider(mockProvider)
      const provider = getProvider()

      expect(provider).toBe(mockProvider)
    })

    it('should throw after resetting provider to null', () => {
      const mockProvider: StateProvider = {
        createStore: vi.fn(),
      }

      setProvider(mockProvider)
      expect(getProvider()).toBe(mockProvider)

      // Reset to null — should now throw
      setProvider(null as unknown as StateProvider)
      expect(() => getProvider()).toThrow(/No provider set/)
    })
  })

  describe('createStore', () => {
    it('should create a store using the current provider', () => {
      setProvider(createSimpleStateProvider())

      interface TestState {
        count: number
      }

      const config: StoreConfig<TestState> = {
        initialState: { count: 0 },
      }

      const store = createStore(config)

      expect(store).toBeDefined()
      expect(typeof store.getState).toBe('function')
      expect(typeof store.setState).toBe('function')
      expect(typeof store.subscribe).toBe('function')
      expect(typeof store.destroy).toBe('function')
    })

    it('should create a store with the correct initial state', () => {
      setProvider(createSimpleStateProvider())

      interface TestState {
        name: string
        value: number
      }

      const config: StoreConfig<TestState> = {
        initialState: { name: 'test', value: 42 },
      }

      const store = createStore(config)
      expect(store.getState()).toEqual({ name: 'test', value: 42 })
    })
  })

  describe('createLazyStore', () => {
    it('defers provider lookup past module scope and binds to whichever provider is set on first use', () => {
      const store = createLazyStore({ initialState: { open: false } })
      expect(() => store.destroy()).not.toThrow()

      // Bonding a provider after module-scope declaration is picked up on first access.
      const customProvider = createSimpleStateProvider()
      const createSpy = vi.spyOn(customProvider, 'createStore')
      setProvider(customProvider)
      expect(store.getState()).toEqual({ open: false })
      expect(createSpy).toHaveBeenCalledTimes(1)

      const seen: boolean[] = []
      const unsub = store.subscribe((next) => seen.push(next.open))
      store.setState({ open: true })
      expect(store.getState()).toEqual({ open: true })
      expect(seen).toEqual([true])
      unsub()
      store.destroy()
    })

    it('falls back to simpleProvider by default when unbonded, and throws when fallbackToSimple is false', () => {
      const fallbackStore = createLazyStore({ initialState: { count: 1 } })
      expect(fallbackStore.getState()).toEqual({ count: 1 })
      fallbackStore.setState({ count: 2 })
      expect(fallbackStore.getState()).toEqual({ count: 2 })
      fallbackStore.destroy()

      const strictStore = createLazyStore(
        { initialState: { count: 0 } },
        { fallbackToSimple: false },
      )
      expect(() => strictStore.getState()).toThrow(/No provider set/)
      setProvider(createSimpleStateProvider())
      expect(strictStore.getState()).toEqual({ count: 0 })
      strictStore.destroy()
    })
  })
})
