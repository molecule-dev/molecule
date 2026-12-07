import { beforeEach, describe, expect, it } from 'vitest'

import { bond, configure, reset } from '@molecule/api-bond'

import {
  getAllProviders,
  getProvider,
  getProviderByName,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { AIDecisionsProvider, DecideResult, DecisionQuestion } from '../types.js'

const makeStub = (name: string): AIDecisionsProvider => ({
  name,
  async decide<Q extends Record<string, DecisionQuestion>>(): Promise<DecideResult<Q>> {
    return { answers: {} as DecideResult<Q>['answers'] }
  },
})

describe('ai-decisions accessor', () => {
  beforeEach(() => {
    reset()
    configure({})
  })

  it('returns null / false when nothing is bonded', () => {
    expect(getProvider()).toBeNull()
    expect(hasProvider()).toBe(false)
  })

  it('requireProvider throws a helpful error when nothing is bonded', () => {
    expect(() => requireProvider()).toThrow(/ai-decisions provider/)
  })

  it('bonds a singleton', () => {
    const stub = makeStub('laya')
    setProvider(stub)
    expect(getProvider()).toBe(stub)
    expect(requireProvider()).toBe(stub)
    expect(hasProvider()).toBe(true)
  })

  it('bonds named providers and registers the first as the singleton', () => {
    const a = makeStub('laya')
    const b = makeStub('jev')
    setProvider('laya', a)
    setProvider('jev', b)
    expect(getProviderByName('laya')).toBe(a)
    expect(getProviderByName('jev')).toBe(b)
    expect(getProvider()).toBe(a)
    expect(hasProvider('jev')).toBe(true)
    expect([...getAllProviders().keys()].sort()).toEqual(['jev', 'laya'])
  })

  it('sees a provider bonded by name alone, which getProvider() returns', () => {
    // One named provider and no singleton: the form a bond setup uses.
    const a = makeStub('laya')
    bond('ai-decisions', 'laya', a)
    expect(getProvider()).toBe(a)
    expect(hasProvider()).toBe(true)
  })

  it('stays false while two named providers leave the default one ambiguous', () => {
    bond('ai-decisions', 'laya', makeStub('laya'))
    bond('ai-decisions', 'jev', makeStub('jev'))
    expect(getProvider()).toBeNull()
    expect(hasProvider()).toBe(false)
  })

  it('returns null for an unknown name', () => {
    expect(getProviderByName('nope')).toBeNull()
  })
})
