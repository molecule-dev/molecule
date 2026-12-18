import { describe, expect, it, vi } from 'vitest'

import type { HttpClient, HttpResponse } from '@molecule/app-http'

import {
  isDeprecated,
  isFreeTierModel,
  isSelectableModel,
  loadAIModels,
  modelBlendedCost,
  partitionByDeprecation,
  pickFreeTierModel,
} from '../load.js'
import type { AppModelDefinition, ListAIModelsResponse } from '../types.js'

function fakeHttp(models: AppModelDefinition[]): HttpClient {
  const body: ListAIModelsResponse = { models }
  // Only the methods loadAIModels touches are filled; the rest are unused stubs.
  const client: HttpClient = {
    baseURL: '',
    defaultHeaders: {},
    // `HttpClient.get` is generic: the caller picks `T` (`loadAIModels` reads the body
    // as `ListAIModelsResponse`), so the fake hands back its one body as that `T`, the
    // way a real transport hands back the parsed JSON.
    get: async <T>(url: string): Promise<HttpResponse<T>> => ({
      data: body as T,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: { method: 'GET', url },
    }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    request: vi.fn(),
    addRequestInterceptor: vi.fn(() => () => undefined),
    addResponseInterceptor: vi.fn(() => () => undefined),
    addErrorInterceptor: vi.fn(() => () => undefined),
    setAuthToken: vi.fn(),
    getAuthToken: vi.fn(() => null),
    onAuthError: vi.fn(() => () => undefined),
  }
  vi.spyOn(client, 'get')
  return client
}

function fixtureModel(overrides: Partial<AppModelDefinition> = {}): AppModelDefinition {
  return {
    id: 'test-model',
    provider: 'anthropic',
    label: 'Test',
    description: 'Test model',
    contextWindow: 100_000,
    maxOutputTokens: 8_000,
    supportsThinking: false,
    thinkingBudgetTokens: 0,
    thinkingConfigurable: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsTools: true,
    inputPricePerMTok: 1,
    outputPricePerMTok: 5,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 1.25,
    knowledgeCutoff: '2025-01-01',
    ...overrides,
  }
}

describe('loadAIModels', () => {
  it('fetches GET /ai/models by default', async () => {
    const http = fakeHttp([])
    await loadAIModels(http)
    expect(http.get).toHaveBeenCalledWith('/ai/models')
  })

  it('uses an override path when provided', async () => {
    const http = fakeHttp([])
    await loadAIModels(http, '/custom/path')
    expect(http.get).toHaveBeenCalledWith('/custom/path')
  })

  it('returns the models array from the response body', async () => {
    const expected = [fixtureModel({ id: 'a' }), fixtureModel({ id: 'b' })]
    const result = await loadAIModels(fakeHttp(expected))
    expect(result).toEqual(expected)
  })
})

describe('pickFreeTierModel', () => {
  it('returns the model marked with freeTier: true', () => {
    const free = fixtureModel({ id: 'free', freeTier: true })
    const models = [fixtureModel({ id: 'paid' }), free, fixtureModel({ id: 'other' })]
    expect(pickFreeTierModel(models)).toBe(free)
  })

  it('returns undefined when no model is marked free-tier', () => {
    expect(pickFreeTierModel([fixtureModel(), fixtureModel({ id: 'x' })])).toBeUndefined()
  })

  it('ignores a disabled or superseded free-tier model', () => {
    expect(
      pickFreeTierModel([fixtureModel({ id: 'free', freeTier: true, disabled: true })]),
    ).toBeUndefined()
    expect(
      pickFreeTierModel([fixtureModel({ id: 'free', freeTier: true, supersededBy: 'newer' })]),
    ).toBeUndefined()
  })
})

describe('isFreeTierModel', () => {
  const freeDefault = fixtureModel({
    id: 'deepseek-flash',
    freeTier: true,
    inputPricePerMTok: 0.2,
    outputPricePerMTok: 0.6,
    cacheReadPricePerMTok: 0.006,
    cacheWritePricePerMTok: 0.2,
  })
  const cheaper = fixtureModel({
    id: 'qwen4-35b-a3b',
    inputPricePerMTok: 0.06,
    outputPricePerMTok: 0.36,
    cacheReadPricePerMTok: 0.003,
    cacheWritePricePerMTok: 0.06,
  })
  const equalPrice = fixtureModel({
    id: 'same-price',
    inputPricePerMTok: 0.2,
    outputPricePerMTok: 0.6,
    cacheReadPricePerMTok: 0.006,
    cacheWritePricePerMTok: 0.2,
  })
  const pricier = fixtureModel({
    id: 'paid-model',
    inputPricePerMTok: 1,
    outputPricePerMTok: 5,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 1.25,
  })
  const regionalSplit = fixtureModel({
    id: 'regional-split',
    regions: ['us', 'cn'],
    inputPricePerMTok: 0.05,
    outputPricePerMTok: 0.25,
    cacheReadPricePerMTok: 0.002,
    cacheWritePricePerMTok: 0.05,
    regionPricing: {
      us: { inputPricePerMTok: 0.8, outputPricePerMTok: 3, cacheReadPricePerMTok: 0.08 },
    },
  })
  const custom = fixtureModel({
    id: 'custom/local/model',
    provider: 'custom',
    inputPricePerMTok: 0,
    outputPricePerMTok: 0,
    cacheReadPricePerMTok: 0,
    cacheWritePricePerMTok: 0,
  })
  const catalog = [freeDefault, cheaper, equalPrice, pricier, regionalSplit, custom]

  it('allows the free-tier default and strictly cheaper platform models', () => {
    expect(modelBlendedCost(cheaper)).toBeLessThan(modelBlendedCost(freeDefault))
    expect(isFreeTierModel(freeDefault, catalog)).toBe(true)
    expect(isFreeTierModel(cheaper, catalog)).toBe(true)
    expect(isFreeTierModel(equalPrice, catalog)).toBe(false)
    expect(isFreeTierModel(pricier, catalog)).toBe(false)
  })

  it('checks per-region pricing and excludes custom, disabled, superseded, and unpriced models', () => {
    expect(isFreeTierModel(regionalSplit, catalog, 'us')).toBe(false)
    expect(isFreeTierModel(regionalSplit, catalog, 'cn')).toBe(true)
    expect(isFreeTierModel(custom, catalog)).toBe(false)
    expect(isFreeTierModel({ ...cheaper, disabled: true }, catalog)).toBe(false)
    expect(isFreeTierModel({ ...cheaper, supersededBy: 'newer' }, catalog)).toBe(false)
    const unpriced = { ...pricier, inputPricePerMTok: undefined as unknown as number }
    expect(isFreeTierModel(unpriced, catalog)).toBe(false)
  })
})

describe('isSelectableModel', () => {
  it('is true for a plain model and for a merely deprecated one', () => {
    expect(isSelectableModel(fixtureModel())).toBe(true)
    expect(isSelectableModel(fixtureModel({ deprecatedAt: '2026-01-01' }))).toBe(true)
  })

  it('is false for disabled and superseded models', () => {
    expect(isSelectableModel(fixtureModel({ disabled: true }))).toBe(false)
    expect(isSelectableModel(fixtureModel({ supersededBy: 'newer' }))).toBe(false)
  })
})

describe('isDeprecated', () => {
  it('is false when deprecatedAt is undefined', () => {
    expect(isDeprecated(fixtureModel(), '2026-06-01')).toBe(false)
  })

  it('is true when deprecatedAt is on or before now', () => {
    expect(isDeprecated(fixtureModel({ deprecatedAt: '2026-05-01' }), '2026-06-01')).toBe(true)
    expect(isDeprecated(fixtureModel({ deprecatedAt: '2026-06-01' }), '2026-06-01')).toBe(true)
  })

  it('is false when deprecatedAt is after now (scheduled future deprecation)', () => {
    expect(isDeprecated(fixtureModel({ deprecatedAt: '2026-12-01' }), '2026-06-01')).toBe(false)
  })
})

describe('partitionByDeprecation', () => {
  it('splits current from deprecated relative to now', () => {
    const a = fixtureModel({ id: 'a' })
    const b = fixtureModel({ id: 'b', deprecatedAt: '2026-05-01' })
    const c = fixtureModel({ id: 'c', deprecatedAt: '2027-01-01' })
    const result = partitionByDeprecation([a, b, c], '2026-06-01')
    expect(result.current.map((m) => m.id)).toEqual(['a', 'c'])
    expect(result.deprecated.map((m) => m.id)).toEqual(['b'])
  })

  it('preserves order within each partition', () => {
    const models = [
      fixtureModel({ id: 'first' }),
      fixtureModel({ id: 'old-1', deprecatedAt: '2026-01-01' }),
      fixtureModel({ id: 'second' }),
      fixtureModel({ id: 'old-2', deprecatedAt: '2026-02-01' }),
    ]
    const result = partitionByDeprecation(models, '2026-06-01')
    expect(result.current.map((m) => m.id)).toEqual(['first', 'second'])
    expect(result.deprecated.map((m) => m.id)).toEqual(['old-1', 'old-2'])
  })

  it('returns all as current when none are deprecated', () => {
    const models = [fixtureModel({ id: 'a' }), fixtureModel({ id: 'b' })]
    const result = partitionByDeprecation(models, '2026-06-01')
    expect(result.current).toHaveLength(2)
    expect(result.deprecated).toHaveLength(0)
  })

  it('drops disabled and superseded models from BOTH partitions', () => {
    // An older generation must not reappear under "Older models" — the picker
    // offers exactly one generation per family.
    const models = [
      fixtureModel({ id: 'current' }),
      fixtureModel({ id: 'retired', disabled: true }),
      fixtureModel({ id: 'old-gen', deprecatedAt: '2026-01-01', supersededBy: 'current' }),
      fixtureModel({ id: 'old-gen-undated', supersededBy: 'current' }),
    ]
    const result = partitionByDeprecation(models, '2026-06-01')
    expect(result.current.map((m) => m.id)).toEqual(['current'])
    expect(result.deprecated).toHaveLength(0)
  })
})
