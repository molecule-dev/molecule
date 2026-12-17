import { afterEach, describe, expect, it } from 'vitest'

import { bond, unbond } from '@molecule/app-bond'

import { getProvider, hasProvider, setProvider } from '../provider.js'
import type { ErrorTrackingProvider } from '../types.js'

const makeProvider = (): ErrorTrackingProvider => ({
  captureException: () => 'event-1',
  captureMessage: () => 'event-2',
})

describe('error tracking provider accessor', () => {
  afterEach(() => {
    unbond('error-tracking')
  })

  it('reports no provider and returns null while unbonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeNull()
  })

  it('returns the provider registered with setProvider', () => {
    const provider = makeProvider()
    setProvider(provider)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
  })

  it('shares the registry slot with bond("error-tracking", provider)', () => {
    const provider = makeProvider()
    bond('error-tracking', provider)
    expect(getProvider()).toBe(provider)
  })

  it('replaces an earlier provider with a later setProvider call', () => {
    const first = makeProvider()
    const second = makeProvider()
    setProvider(first)
    setProvider(second)
    expect(getProvider()).toBe(second)
  })
})
