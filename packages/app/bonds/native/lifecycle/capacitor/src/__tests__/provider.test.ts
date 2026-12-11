/**
 * Tests for `@molecule/app-lifecycle-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorLifecycleProvider } from '../provider.js'
import type { CapacitorAppPlugin, CapacitorNetworkPlugin } from '../types.js'

const createMockApp = () => {
  const listeners = new Map<string, Array<(payload: unknown) => void>>()
  const emit = (event: string, payload?: unknown) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(payload)
    }
  }
  const removeSpy = vi.fn().mockResolvedValue(undefined)
  const app: CapacitorAppPlugin & { emit: typeof emit; removeSpy: typeof removeSpy } = {
    emit,
    removeSpy,
    getLaunchUrl: vi.fn().mockResolvedValue({ url: 'https://tricepmail.com/inbox/99' }),
    addListener: vi
      .fn()
      .mockImplementation(async (event: string, fn: (payload: unknown) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return {
          remove: async () => {
            await removeSpy()
            const current = listeners.get(event) ?? []
            const idx = current.indexOf(fn)
            if (idx >= 0) current.splice(idx, 1)
          },
        }
      }) as CapacitorAppPlugin['addListener'],
  }
  return app
}

const createMockNetwork = () => {
  const listeners: Array<(status: { connected: boolean; connectionType: string }) => void> = []
  const network: CapacitorNetworkPlugin & {
    emit: (status: { connected: boolean; connectionType: string }) => void
  } = {
    emit: (status) => {
      for (const fn of [...listeners]) fn(status)
    },
    getStatus: vi.fn().mockResolvedValue({ connected: true, connectionType: 'cellular' }),
    addListener: vi.fn().mockImplementation(async (_event, fn) => {
      listeners.push(fn)
      return {
        remove: vi.fn().mockImplementation(async () => {
          const idx = listeners.indexOf(fn)
          if (idx >= 0) listeners.splice(idx, 1)
        }),
      }
    }),
  }
  return network
}

describe('@molecule/app-lifecycle-capacitor', () => {
  it('tracks appStateChange transitions and deep link appUrlOpen events', async () => {
    const app = createMockApp()
    const network = createMockNetwork()
    const lifecycle = createCapacitorLifecycleProvider({ app, network })

    expect(lifecycle.getAppState()).toBe('active')
    expect(await lifecycle.getLaunchInfo()).toEqual({
      coldStart: true,
      url: 'https://tricepmail.com/inbox/99',
    })

    const stateChanges = vi.fn()
    const urlOpens = vi.fn()
    const unsubState = lifecycle.onAppStateChange(stateChanges)
    const unsubUrl = lifecycle.onUrlOpen(urlOpens)
    await new Promise((resolve) => setTimeout(resolve, 0))

    app.emit('appStateChange', { isActive: false })
    expect(lifecycle.getAppState()).toBe('background')
    expect(stateChanges).toHaveBeenCalledWith(
      expect.objectContaining({ previous: 'active', current: 'background' }),
    )

    app.emit('appUrlOpen', { url: 'tricepmail://compose?to=luke@example.com' })
    expect(urlOpens).toHaveBeenCalledWith('tricepmail://compose?to=luke@example.com')

    unsubState()
    unsubUrl()
    expect(app.removeSpy).toHaveBeenCalledTimes(2)
    lifecycle.destroy()
  })

  it('reports and subscribes to Capacitor Network status with cellular isExpensive flag', async () => {
    const app = createMockApp()
    const network = createMockNetwork()
    const lifecycle = createCapacitorLifecycleProvider({ app, network })

    expect(await lifecycle.getNetworkState()).toEqual({
      connected: true,
      connectionType: 'cellular',
      isExpensive: true,
    })

    const onNet = vi.fn()
    const unsub = lifecycle.onNetworkChange(onNet)
    await Promise.resolve()

    network.emit({ connected: true, connectionType: 'wifi' })
    expect(onNet).toHaveBeenCalledWith({
      connected: true,
      connectionType: 'wifi',
      isExpensive: false,
    })

    unsub()
    lifecycle.destroy()
  })
})
