import { describe, expect, it } from 'vitest'

import type { ModelTokenRates } from '../lookup.js'
import {
  effectiveBaseRates,
  effectiveLongContextPricing,
  effectiveModelRegion,
  effectivePeakPricing,
  freeTierEligibleRegions,
  getAvailableModels,
  getFreeTierDefaultModel,
  getModel,
  getModelsByProvider,
  isFreeTierEligible,
  isSelectableModel,
  MODEL_IDS,
  modelBlendedCost,
  modelRegionRates,
  priceMultiplierAt,
  resolveSelectableModelId,
  withEffectivePricing,
} from '../lookup.js'
import { MODELS } from '../models.js'
import type { ModelDefinition } from '../types.js'

/**
 * Names of the per-MTok rates two models bill differently, read through
 * `modelRegionRates` — the call metering makes — at one instant.
 *
 * @param a - One model.
 * @param b - The other model.
 * @param at - The instant to price at.
 * @returns The rate fields whose values differ, e.g. `['outputPricePerMTok']`.
 */
function differingRates(a: ModelDefinition, b: ModelDefinition, at: Date): string[] {
  const left = modelRegionRates(a, undefined, at)
  const right = modelRegionRates(b, undefined, at)
  return (Object.keys(left) as (keyof ModelTokenRates)[]).filter(
    (field) => left[field] !== right[field],
  )
}

/**
 * Assert a peak window's `daysOfWeekUtc` is a set of distinct UTC weekday
 * numbers, or absent (which means every day).
 *
 * @param days - The window's day list, if it declares one.
 * @param label - Prefix identifying the model and window in failure output.
 */
function expectValidPeakDays(days: number[] | undefined, label: string): void {
  if (days === undefined) return
  for (const d of days) {
    expect(Number.isInteger(d) && d >= 0 && d <= 6, `${label} day ${d} must be 0-6 (Sun-Sat)`).toBe(
      true,
    )
  }
  expect(new Set(days).size, `${label} day list must not repeat a day`).toBe(days.length)
}

// ---------------------------------------------------------------------------
// webSearchToolType on model definitions
// ---------------------------------------------------------------------------

describe('webSearchToolType', () => {
  const modelsWithWebSearch = MODELS.filter((m) => m.webSearchToolType)
  const modelsWithoutWebSearch = MODELS.filter((m) => !m.webSearchToolType)

  it('is set on all Anthropic models', () => {
    const anthropic = MODELS.filter((m) => m.provider === 'anthropic')
    expect(anthropic.length).toBeGreaterThan(0)
    for (const m of anthropic) {
      expect(m.webSearchToolType).toBeDefined()
    }
    expect(MODELS.find((m) => m.id === 'claude-opus-4-6')!.webSearchToolType).toBe(
      'web_search_20260209',
    )
    expect(MODELS.find((m) => m.id === 'claude-sonnet-4-6')!.webSearchToolType).toBe(
      'web_search_20260209',
    )
    expect(MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!.webSearchToolType).toBe(
      'web_search_20250305',
    )
  })

  it('is set on Google and OpenAI models, and NOT on Zhipu', () => {
    // OpenAI: the bond calls /v1/responses, which serves `web_search`.
    const openai = MODELS.filter((m) => m.provider === 'openai')
    expect(openai.length).toBeGreaterThan(0)
    for (const m of openai) {
      expect(m.webSearchToolType).toBe('web_search')
    }
    // Zhipu's web_search never runs with function tools present or on a
    // stream — advertising it told the model it had a tool that never ran.
    for (const m of MODELS.filter((m) => m.provider === 'zhipu')) {
      expect(m.webSearchToolType).toBeUndefined()
    }
    const google = MODELS.filter((m) => m.provider === 'google')
    for (const m of google) {
      expect(m.webSearchToolType).toBe('google_search')
    }
  })

  it('is set, with the vendor price, on the xAI and MiniMax models whose search ran live', () => {
    // Each entry ran a real search beside a function tool on a streaming
    // request through its bond (2026-12-06) on the host the platform dispatches
    // it to — the rule the field's own doc states. The prices are the vendors'
    // list prices per 1,000 searches.
    const proven = {
      'grok-4.7': 5, // "$5" per 1k calls (docs.grok.com/developers/pricing)
      'minimax-m4': 10, // "$0.01 / request" (platform.minimax.io/docs/pricing/overview)
      'minimax-m3.1-flash': 10,
    }
    for (const [id, price] of Object.entries(proven)) {
      const model = MODELS.find((m) => m.id === id)
      expect(model, id).toBeDefined()
      expect(model!.webSearchToolType, id).toBe('web_search')
      expect(model!.webSearchPricePer1k, id).toBe(price)
    }
    // No other model of these providers carries it: a model with a re-host
    // region is served there by a host with no server tools, and the rest
    // were never proven live.
    for (const m of MODELS.filter((m) => ['xai', 'minimax'].includes(m.provider))) {
      if (Object.hasOwn(proven, m.id)) continue
      expect(m.webSearchToolType, m.id).toBeUndefined()
    }
  })

  it('is set on NO Kimi model: a Moonshot search turn does not reliably answer', () => {
    // kimi-k3.1-pro and kimi-k3.1-pro-highspeed were flagged on 2026-12-06
    // after a live search. Re-measured 2026-12-28: through the bond no search
    // ran at all (Moonshot's Responses endpoint had stopped searching for a
    // message with a bare content string), and with the content-parts shape
    // that makes it run, 10 of 18 turns on kimi-k3.1-pro and 6 of 18 on
    // kimi-k3.2-flash at reasoning_effort high (the catalog default) completed
    // holding a search and reasoning but no message. kimi-k3.2-flash was added
    // that day and never flagged. Re-flag only after a search turn answers
    // reliably beside a function tool.
    const kimi = MODELS.filter((m) => m.provider === 'moonshot')
    expect(kimi.length).toBeGreaterThan(0)
    for (const m of kimi) {
      expect(m.webSearchToolType, m.id).toBeUndefined()
      expect(m.webSearchPricePer1k, m.id).toBeUndefined()
    }
  })

  it('every model with webSearchToolType has a non-empty string', () => {
    for (const m of modelsWithWebSearch) {
      expect(typeof m.webSearchToolType).toBe('string')
      expect(m.webSearchToolType!.length).toBeGreaterThan(0)
    }
  })

  it('models without webSearchToolType have it undefined', () => {
    for (const m of modelsWithoutWebSearch) {
      expect(m.webSearchToolType).toBeUndefined()
    }
  })

  it('every model with webSearchToolType prices its searches (no unmetered search tool)', () => {
    const unpriced = modelsWithWebSearch.filter(
      (m) =>
        typeof m.webSearchPricePer1k !== 'number' ||
        !Number.isFinite(m.webSearchPricePer1k) ||
        m.webSearchPricePer1k <= 0,
    )
    expect(unpriced.map((m) => m.id)).toEqual([])
  })

  it('no model prices searches it cannot run', () => {
    for (const m of modelsWithoutWebSearch) {
      expect(m.webSearchPricePer1k).toBeUndefined()
    }
  })
})

// ---------------------------------------------------------------------------
// codeExecutionToolType on model definitions
// ---------------------------------------------------------------------------

describe('codeExecutionToolType', () => {
  it('is set on Anthropic Opus and Sonnet (not Haiku)', () => {
    expect(MODELS.find((m) => m.id === 'claude-opus-4-6')!.codeExecutionToolType).toBe(
      'code_execution_20260521',
    )
    expect(MODELS.find((m) => m.id === 'claude-sonnet-4-6')!.codeExecutionToolType).toBe(
      'code_execution_20260521',
    )
    expect(
      MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!.codeExecutionToolType,
    ).toBeUndefined()
  })

  it('is set on OpenAI models as code_interpreter', () => {
    for (const provider of ['openai'] as const) {
      const models = MODELS.filter((m) => m.provider === provider)
      expect(models.length).toBeGreaterThan(0)
      for (const m of models) {
        expect(m.codeExecutionToolType).toBe('code_interpreter')
      }
    }
  })

  it('is set on Google as code_execution', () => {
    const google = MODELS.filter((m) => m.provider === 'google')
    for (const m of google) {
      expect(m.codeExecutionToolType).toBe('code_execution')
    }
  })

  it('is not set on Meta, Moonshot, MiniMax, Alibaba, or Zhipu models', () => {
    for (const provider of ['meta', 'moonshot', 'minimax', 'alibaba', 'zhipu'] as const) {
      const models = MODELS.filter((m) => m.provider === provider)
      for (const m of models) {
        expect(m.codeExecutionToolType).toBeUndefined()
      }
    }
  })
})

// ---------------------------------------------------------------------------
// webFetchToolType on model definitions
// ---------------------------------------------------------------------------

describe('webFetchToolType', () => {
  it('is set on Anthropic Opus, Sonnet, and Haiku', () => {
    expect(MODELS.find((m) => m.id === 'claude-opus-4-6')!.webFetchToolType).toBe(
      'web_fetch_20260209',
    )
    expect(MODELS.find((m) => m.id === 'claude-sonnet-4-6')!.webFetchToolType).toBe(
      'web_fetch_20260209',
    )
    expect(MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!.webFetchToolType).toBe(
      'web_fetch_20250910',
    )
  })

  it('is set on Google as url_context', () => {
    const google = MODELS.filter((m) => m.provider === 'google')
    for (const m of google) {
      expect(m.webFetchToolType).toBe('url_context')
    }
  })

  it('is not set on OpenAI, xAI, Meta, Moonshot, MiniMax, Alibaba, or Zhipu models', () => {
    for (const provider of [
      'openai',
      'xai',
      'meta',
      'moonshot',
      'minimax',
      'alibaba',
      'zhipu',
    ] as const) {
      const models = MODELS.filter((m) => m.provider === provider)
      for (const m of models) {
        expect(m.webFetchToolType).toBeUndefined()
      }
    }
  })
})

// ---------------------------------------------------------------------------
// getModel lookup
// ---------------------------------------------------------------------------

describe('getModel', () => {
  it('returns model definition for valid ID', () => {
    const model = getModel('claude-haiku-4-5-20251001')
    expect(model).toBeDefined()
    expect(model!.provider).toBe('anthropic')
    expect(model!.webSearchToolType).toBe('web_search_20250305')
  })

  it('returns undefined for unknown ID', () => {
    expect(getModel('nonexistent-model')).toBeUndefined()
  })

  it('still returns a disabled model so historical usage stays priceable', () => {
    // grok-code-fast-1 is retired (disabled) but MUST remain priceable: a saved
    // selection or a past usage row can still reference it. NEVER delete it.
    const grokCode = getModel('grok-code-fast-1')
    expect(grokCode).toBeDefined()
    expect(grokCode!.disabled).toBe(true)
    expect(grokCode!.inputPricePerMTok).toBeGreaterThan(0)
    expect(grokCode!.outputPricePerMTok).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// MODEL_IDS set
// ---------------------------------------------------------------------------

describe('MODEL_IDS', () => {
  it('contains every selectable model ID, and excludes disabled + superseded ones', () => {
    for (const model of MODELS) {
      expect(MODEL_IDS.has(model.id), model.id).toBe(isSelectableModel(model))
    }
  })

  it('has one entry per selectable model', () => {
    expect(MODEL_IDS.size).toBe(MODELS.filter(isSelectableModel).length)
  })

  it('returns false for unknown IDs', () => {
    expect(MODEL_IDS.has('nonexistent-model')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Pricing integrity — spend-accounting invariant
//
// Every offered model MUST carry finite, non-negative per-MTok prices. The cost
// accumulator (molecule-dev ai-cost.ts `computeAiCostCents`) prices each turn from
// these and returns 0 for any model it can't price — so an offered-but-unpriced
// model would silently fall through as FREE and under-count real spend. Since
// chat dispatch is clamped to MODEL_IDS, "every MODELS entry is priced" is exactly
// the guarantee that no usable model escapes metering.
// ---------------------------------------------------------------------------

describe('pricing integrity (spend accounting)', () => {
  it('every model has finite, non-negative input + output per-MTok prices', () => {
    for (const model of MODELS) {
      expect(
        Number.isFinite(model.inputPricePerMTok),
        `${model.id} inputPricePerMTok must be a finite number`,
      ).toBe(true)
      expect(
        Number.isFinite(model.outputPricePerMTok),
        `${model.id} outputPricePerMTok must be a finite number`,
      ).toBe(true)
      expect(
        model.inputPricePerMTok,
        `${model.id} inputPricePerMTok must be >= 0`,
      ).toBeGreaterThanOrEqual(0)
      expect(
        model.outputPricePerMTok,
        `${model.id} outputPricePerMTok must be >= 0`,
      ).toBeGreaterThanOrEqual(0)
    }
  })

  it('every model has finite, non-negative cache read + write per-MTok prices', () => {
    // With prompt caching on, cache-read tokens are the DOMINANT input category
    // for the agentic loop. A model that shipped without cache prices (or with
    // them left at 0) would bill the bulk of real spend as FREE — the exact
    // under-counting CST1 fixed. Requiring finite, non-negative cache prices on
    // every offered model is the compile-and-test guard against that regression.
    for (const model of MODELS) {
      expect(
        Number.isFinite(model.cacheReadPricePerMTok),
        `${model.id} cacheReadPricePerMTok must be a finite number`,
      ).toBe(true)
      expect(
        Number.isFinite(model.cacheWritePricePerMTok),
        `${model.id} cacheWritePricePerMTok must be a finite number`,
      ).toBe(true)
      expect(
        model.cacheReadPricePerMTok,
        `${model.id} cacheReadPricePerMTok must be >= 0`,
      ).toBeGreaterThanOrEqual(0)
      expect(
        model.cacheWritePricePerMTok,
        `${model.id} cacheWritePricePerMTok must be >= 0`,
      ).toBeGreaterThanOrEqual(0)
    }
  })

  it('cache reads are never costlier than fresh input; cache writes never cheaper', () => {
    // Sanity bounds that catch a swapped read/write or a misplaced decimal: a
    // cache HIT is always a discount on fresh input, and a cache WRITE never
    // costs less than fresh input (it may carry a premium, e.g. Anthropic 1.25×).
    for (const model of MODELS) {
      expect(
        model.cacheReadPricePerMTok,
        `${model.id} cache read must be <= input price`,
      ).toBeLessThanOrEqual(model.inputPricePerMTok)
      expect(
        model.cacheWritePricePerMTok,
        `${model.id} cache write must be >= input price`,
      ).toBeGreaterThanOrEqual(model.inputPricePerMTok)
    }
  })

  // Google serves these retired ids on another model: /docs/deprecations says
  // the endpoint "automatically routes API requests to" the replacement (read
  // 2026-12-22), so a request to the old id bills on THAT model's card.
  // gemini-3.5-flash kept its own $9.00 output rate for months after Google
  // took that card down and routed the id to gemini-3.6-flash ($7.50), so
  // metering over-charged a fifth on every output token. Add a row when that
  // page gains a routing.
  const ROUTED_TO_ANOTHER_CATALOGED_MODEL: ReadonlyArray<readonly [string, string]> = [
    ['gemini-3.5-flash', 'gemini-3.6-flash'],
    ['gemini-3.7-flash', 'gemini-3.8-flash'],
    ['gemini-4-argon', 'gemini-4-carbon'],
  ]

  it("an id its provider routes to another model bills on that model's card", () => {
    const at = new Date('2026-12-22T00:00:00Z')
    for (const [routedId, servedId] of ROUTED_TO_ANOTHER_CATALOGED_MODEL) {
      const routed = getModel(routedId)
      const served = getModel(servedId)
      // Both ids must be entries the catalog carries: a row naming one it
      // does not would compare nothing.
      expect(routed, routedId).toBeDefined()
      expect(served, servedId).toBeDefined()
      expect(
        differingRates(routed!, served!, at),
        `${routedId} must bill what ${servedId} bills`,
      ).toEqual([])
    }
  })

  it('the routed-card check fails on the stale card it repaired', () => {
    const at = new Date('2026-12-22T00:00:00Z')
    const served = getModel('gemini-3.6-flash')!
    // gemini-3.5-flash as the catalog carried it until 2026-12-22: 3.5 Flash's
    // own output rate, on the model 3.6 Flash serves.
    const stale = { ...served, id: 'gemini-3.5-flash', outputPricePerMTok: 9 }
    expect(differingRates(stale, served, at)).toEqual(['outputPricePerMTok'])
    // And two Google models that are not a routing pair do bill differently.
    expect(differingRates(getModel('gemini-4-carbon')!, getModel('gemini-4-neon')!, at)).toEqual([
      'inputPricePerMTok',
      'outputPricePerMTok',
      'cacheReadPricePerMTok',
      'cacheWritePricePerMTok',
    ])
  })

  it('peakPricing (when declared) has well-formed windows and weekday lists', () => {
    // A peak window bills 2× on the hours it covers, so a malformed one
    // over-bills silently in one direction or under-meters in the other. The
    // day list is the newer half and the easier to get wrong: `[7]` for Sunday
    // (it is `0`) matches no day and quietly disables the surcharge entirely.
    for (const model of MODELS) {
      const peak = model.peakPricing
      if (!peak) continue
      expect(peak.multiplier, `${model.id} peak multiplier must be >= 1`).toBeGreaterThanOrEqual(1)
      for (const w of peak.windows) {
        for (const name of ['startMinuteUtc', 'endMinuteUtc'] as const) {
          expect(
            Number.isInteger(w[name]) && w[name] >= 0 && w[name] <= 1440,
            `${model.id} peak window ${name} must be a minute-of-day`,
          ).toBe(true)
        }
        expectValidPeakDays(w.daysOfWeekUtc, `${model.id} peak window`)
      }
    }
  })

  it('scheduledPricing (when declared) is a dated, well-formed future rate card', () => {
    // A staged price change bills real money the instant it lands, with nobody
    // reviewing it at that moment — so the same bounds the base rates get, plus
    // a parseable instant (an unparseable one is silently ignored by
    // effectiveBaseRates, which would leave a landed change un-billed).
    for (const model of MODELS) {
      const s = model.scheduledPricing
      if (!s) continue
      expect(
        Number.isNaN(Date.parse(s.effectiveFrom)),
        `${model.id} scheduledPricing.effectiveFrom must be a parseable instant`,
      ).toBe(false)
      for (const field of [
        'inputPricePerMTok',
        'outputPricePerMTok',
        'cacheReadPricePerMTok',
        'cacheWritePricePerMTok',
      ] as const) {
        expect(
          Number.isFinite(s[field]),
          `${model.id} scheduledPricing.${field} must be finite`,
        ).toBe(true)
        expect(
          s[field],
          `${model.id} scheduledPricing.${field} must be >= 0`,
        ).toBeGreaterThanOrEqual(0)
      }
      expect(
        s.cacheReadPricePerMTok,
        `${model.id} scheduled cache read must be <= scheduled input price`,
      ).toBeLessThanOrEqual(s.inputPricePerMTok)
      expect(
        s.cacheWritePricePerMTok,
        `${model.id} scheduled cache write must be >= scheduled input price`,
      ).toBeGreaterThanOrEqual(s.inputPricePerMTok)
      if (s.peakPricing) {
        expect(
          s.peakPricing.multiplier,
          `${model.id} scheduled peak multiplier must be >= 1`,
        ).toBeGreaterThanOrEqual(1)
        for (const w of s.peakPricing.windows) {
          for (const [name, value] of Object.entries(w)) {
            if (name === 'daysOfWeekUtc') continue
            expect(
              Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1440,
              `${model.id} scheduled peak window ${name} must be a minute-of-day`,
            ).toBe(true)
          }
          expectValidPeakDays(w.daysOfWeekUtc, `${model.id} scheduled peak window`)
        }
      }
      if (s.longContextPricing) {
        const band = s.longContextPricing
        expect(
          band.aboveInputTokens,
          `${model.id} scheduled band aboveInputTokens must be positive`,
        ).toBeGreaterThan(0)
        for (const field of [
          'inputPricePerMTok',
          'outputPricePerMTok',
          'cacheReadPricePerMTok',
          'cacheWritePricePerMTok',
        ] as const) {
          expect(
            Number.isFinite(band[field]),
            `${model.id} scheduled band.${field} must be finite`,
          ).toBe(true)
          expect(band[field], `${model.id} scheduled band.${field} must be > 0`).toBeGreaterThan(0)
        }
        expect(
          band.cacheReadPricePerMTok,
          `${model.id} scheduled band cache read must be <= band input`,
        ).toBeLessThanOrEqual(band.inputPricePerMTok)
        expect(
          band.cacheWritePricePerMTok,
          `${model.id} scheduled band cache write must be >= band input`,
        ).toBeGreaterThanOrEqual(band.inputPricePerMTok)
      }
    }
  })

  it('fastPricing (when declared) is finite, premium-or-equal, and internally consistent', () => {
    // Fast mode bills at a PREMIUM (Anthropic fast is 2× standard) — a
    // fastPricing block cheaper than base rates, or with swapped cache fields,
    // would under-meter every fast-served turn.
    for (const model of MODELS) {
      if (!model.fastPricing) continue
      const fp = model.fastPricing
      for (const [field, value] of Object.entries(fp)) {
        expect(Number.isFinite(value), `${model.id} fastPricing.${field} must be finite`).toBe(true)
        expect(value, `${model.id} fastPricing.${field} must be >= 0`).toBeGreaterThanOrEqual(0)
      }
      expect(
        fp.inputPricePerMTok,
        `${model.id} fast input must be >= standard input`,
      ).toBeGreaterThanOrEqual(model.inputPricePerMTok)
      expect(
        fp.outputPricePerMTok,
        `${model.id} fast output must be >= standard output`,
      ).toBeGreaterThanOrEqual(model.outputPricePerMTok)
      expect(
        fp.cacheReadPricePerMTok,
        `${model.id} fast cache read must be <= fast input price`,
      ).toBeLessThanOrEqual(fp.inputPricePerMTok)
      expect(
        fp.cacheWritePricePerMTok,
        `${model.id} fast cache write must be >= fast input price`,
      ).toBeGreaterThanOrEqual(fp.inputPricePerMTok)
    }
  })

  it('every model has a non-empty id and label', () => {
    for (const model of MODELS) {
      expect(typeof model.id === 'string' && model.id.length > 0).toBe(true)
      expect(typeof model.label === 'string' && model.label.length > 0).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// getModelsByProvider
// ---------------------------------------------------------------------------

describe('getModelsByProvider', () => {
  it('returns Anthropic models', () => {
    const models = getModelsByProvider('anthropic')
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      expect(m.provider).toBe('anthropic')
    }
  })

  it('returns models for each provider that has entries', () => {
    const providers = [...new Set(MODELS.map((m) => m.provider))]
    for (const provider of providers) {
      const models = getModelsByProvider(provider)
      expect(models.length).toBeGreaterThan(0)
      for (const m of models) {
        expect(m.provider).toBe(provider)
      }
    }
  })

  it('returns all models for a provider (not a subset)', () => {
    const providers = [...new Set(MODELS.map((m) => m.provider))]
    for (const provider of providers) {
      const expected = MODELS.filter((m) => m.provider === provider).length
      expect(getModelsByProvider(provider).length).toBe(expected)
    }
  })
})

// ---------------------------------------------------------------------------
// getAvailableModels
// ---------------------------------------------------------------------------

describe('getAvailableModels', () => {
  it('returns models only from available providers (Set)', () => {
    const available = new Set<(typeof MODELS)[number]['provider']>(['anthropic'])
    const models = getAvailableModels(available)
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      expect(m.provider).toBe('anthropic')
    }
  })

  it('accepts an array of providers', () => {
    const models = getAvailableModels(['anthropic', 'openai'])
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      expect(['anthropic', 'openai']).toContain(m.provider)
    }
  })

  it('returns empty for empty provider set', () => {
    expect(getAvailableModels(new Set())).toEqual([])
  })

  it('returns all selectable models when all providers are available', () => {
    const allProviders = new Set(MODELS.map((m) => m.provider))
    expect(getAvailableModels(allProviders).length).toBe(MODELS.filter(isSelectableModel).length)
  })

  it('excludes disabled models even when their provider is available', () => {
    const xaiModels = getAvailableModels(['xai'])
    expect(xaiModels.length).toBeGreaterThan(0)
    for (const m of xaiModels) {
      expect(m.disabled, m.id).not.toBe(true)
    }
    expect(xaiModels.some((m) => m.id === 'grok-code-fast-1')).toBe(false)
  })

  it('excludes superseded models even when their provider is available', () => {
    // The picker offers ONE generation per family: an older generation that is
    // still served upstream (grok-4.5 next to grok-4.7) must not be listed.
    const xaiModels = getAvailableModels(['xai'])
    expect(xaiModels.some((m) => m.id === 'grok-4.3')).toBe(false)
    expect(xaiModels.some((m) => m.id === 'grok-4.5')).toBe(false)
    expect(xaiModels.some((m) => m.id === 'grok-4.6')).toBe(false)
    expect(xaiModels.some((m) => m.id === 'grok-4.7')).toBe(true)
    for (const m of getAvailableModels(new Set(MODELS.map((x) => x.provider)))) {
      expect(m.supersededBy, m.id).toBeUndefined()
    }
  })
})

// ---------------------------------------------------------------------------
// Model data integrity
// ---------------------------------------------------------------------------

describe('model data integrity', () => {
  it('has exactly one freeTier model', () => {
    const freeTierModels = MODELS.filter((m) => m.freeTier)
    expect(freeTierModels).toHaveLength(1)
    expect(freeTierModels[0].id).toBe('deepseek-flash')
  })

  it('the freeTier model is not disabled', () => {
    // A disabled free-tier model would leave the IDE with no usable default.
    const free = MODELS.find((m) => m.freeTier)
    expect(free).toBeDefined()
    expect(free!.disabled).not.toBe(true)
  })

  it('sets thinkingConfigurable on all models with supportsThinking', () => {
    for (const model of MODELS) {
      if (model.supportsThinking) {
        expect(typeof model.thinkingConfigurable).toBe('boolean')
      }
    }
  })

  it('has positive pricing on every model', () => {
    for (const model of MODELS) {
      expect(model.inputPricePerMTok).toBeGreaterThan(0)
      expect(model.outputPricePerMTok).toBeGreaterThan(0)
    }
  })
})

describe('scheduledPricing (announced, dated price changes)', () => {
  const BEFORE = new Date('2026-08-16T15:59:59Z')
  const AT = new Date('2026-08-16T16:00:00Z')
  const AFTER = new Date('2026-08-17T12:00:00Z')

  const staged = {
    ...MODELS.find((m) => m.id === 'claude-sonnet-5')!,
    inputPricePerMTok: 1,
    outputPricePerMTok: 2,
    cacheReadPricePerMTok: 0.1,
    cacheWritePricePerMTok: 1,
    regionPricing: { us: { inputPricePerMTok: 9, outputPricePerMTok: 9 } },
    regions: ['cn', 'us'],
    scheduledPricing: {
      effectiveFrom: '2026-08-16T16:00:00Z',
      inputPricePerMTok: 3,
      outputPricePerMTok: 6,
      cacheReadPricePerMTok: 0.3,
      cacheWritePricePerMTok: 3,
      peakPricing: { windows: [{ startMinuteUtc: 60, endMinuteUtc: 240 }], multiplier: 2 },
    },
  }

  it('bills the base rates until the instant, the staged rates from it', () => {
    expect(effectiveBaseRates(staged, BEFORE).inputPricePerMTok).toBe(1)
    // Half-open at the instant itself: the change IS in force at effectiveFrom.
    expect(effectiveBaseRates(staged, AT).inputPricePerMTok).toBe(3)
    expect(effectiveBaseRates(staged, AFTER)).toEqual({
      inputPricePerMTok: 3,
      outputPricePerMTok: 6,
      cacheReadPricePerMTok: 0.3,
      cacheWritePricePerMTok: 3,
    })
  })

  it('leaves regionPricing alone — a re-host does not reprice because the native provider did', () => {
    // The US entry is another host's rate card; only the base (native) rates
    // are scheduled. Pricing the re-host off the native change would invent a
    // number no provider published.
    expect(modelRegionRates(staged, 'us', BEFORE).inputPricePerMTok).toBe(9)
    expect(modelRegionRates(staged, 'us', AFTER).inputPricePerMTok).toBe(9)
    expect(modelRegionRates(staged, 'cn', BEFORE).inputPricePerMTok).toBe(1)
    expect(modelRegionRates(staged, 'cn', AFTER).inputPricePerMTok).toBe(3)
  })

  it('defaults to NOW so a caller cannot keep billing a superseded rate by omitting the instant', () => {
    const past = {
      ...staged,
      scheduledPricing: { ...staged.scheduledPricing, effectiveFrom: '2020-01-01T00:00:00Z' },
    }
    expect(modelRegionRates(past, 'cn').inputPricePerMTok).toBe(3)
    expect(effectiveBaseRates(past).inputPricePerMTok).toBe(3)
  })

  it('ignores an unparseable effectiveFrom rather than repricing on it', () => {
    // Failing OPEN here would silently move real money on a typo; the verified
    // current rates stay in force and the invariant test catches the typo.
    const broken = {
      ...staged,
      scheduledPricing: { ...staged.scheduledPricing, effectiveFrom: 'not-a-date' },
    }
    expect(effectiveBaseRates(broken, AFTER).inputPricePerMTok).toBe(1)
    expect(effectivePeakPricing(broken, AFTER)).toBeUndefined()
  })

  it('carries existing peak windows through when the staged entry omits them', () => {
    const existing = { windows: [{ startMinuteUtc: 0, endMinuteUtc: 60 }], multiplier: 3 }
    const noPeak = {
      ...staged,
      peakPricing: existing,
      scheduledPricing: { ...staged.scheduledPricing, peakPricing: undefined },
    }
    expect(effectivePeakPricing(noPeak, BEFORE)).toBe(existing)
    expect(effectivePeakPricing(noPeak, AFTER)).toBe(existing)
  })

  it('can schedule the END of peak pricing with an explicit empty window list', () => {
    const ending = {
      ...staged,
      peakPricing: { windows: [{ startMinuteUtc: 0, endMinuteUtc: 1440 }], multiplier: 2 },
      scheduledPricing: { ...staged.scheduledPricing, peakPricing: { windows: [], multiplier: 1 } },
    }
    expect(priceMultiplierAt(ending, BEFORE)).toBe(2)
    expect(priceMultiplierAt(ending, AFTER)).toBe(1)
  })

  it('withEffectivePricing folds the effective rates in and strips the schedule', () => {
    const before = withEffectivePricing(staged, BEFORE)
    expect(before.inputPricePerMTok).toBe(1)
    expect(before.peakPricing).toBeUndefined()
    expect(before.scheduledPricing).toBeUndefined()

    const after = withEffectivePricing(staged, AFTER)
    expect(after.inputPricePerMTok).toBe(3)
    expect(after.cacheReadPricePerMTok).toBe(0.3)
    expect(after.peakPricing).toEqual(staged.scheduledPricing.peakPricing)
    expect(after.scheduledPricing).toBeUndefined()
    // Everything else survives the projection untouched.
    expect(after.id).toBe(staged.id)
    expect(after.regionPricing).toEqual(staged.regionPricing)
  })

  it('returns models without a schedule unchanged', () => {
    const plain = MODELS.find((m) => m.id === 'claude-sonnet-5')!
    expect(withEffectivePricing(plain, AFTER)).toBe(plain)
  })

  // A banded model (claude-haiku-5-5, the 5×-above-100K card) with a staged
  // change that moves BOTH cards — the case where a static-only band would go
  // stale the instant the scheduled base rates land.
  const bandedStaged = {
    ...MODELS.find((m) => m.id === 'claude-haiku-5-5')!,
    scheduledPricing: {
      effectiveFrom: '2027-01-15T00:00:00Z',
      inputPricePerMTok: 0.8,
      outputPricePerMTok: 4,
      cacheReadPricePerMTok: 0.08,
      cacheWritePricePerMTok: 1,
      longContextPricing: {
        aboveInputTokens: 100_000,
        inputPricePerMTok: 4,
        outputPricePerMTok: 20,
        cacheReadPricePerMTok: 0.4,
        cacheWritePricePerMTok: 5,
      },
    },
  }
  const BAND_BEFORE = new Date('2027-01-14T23:59:59Z')
  const BAND_AFTER = new Date('2027-01-15T00:00:01Z')

  it('replaces the long-context band from the same instant when the staged entry declares one', () => {
    // Before the instant, the static cards bill — short and long prompts alike.
    expect(modelRegionRates(bandedStaged, undefined, BAND_BEFORE).inputPricePerMTok).toBe(0.1)
    expect(modelRegionRates(bandedStaged, undefined, BAND_BEFORE, 100_001).inputPricePerMTok).toBe(
      0.5,
    )
    // From the instant, the scheduled base bills short prompts …
    expect(modelRegionRates(bandedStaged, undefined, BAND_AFTER)).toEqual({
      inputPricePerMTok: 0.8,
      outputPricePerMTok: 4,
      cacheReadPricePerMTok: 0.08,
      cacheWritePricePerMTok: 1,
    })
    // … and the scheduled band bills long ones — NOT the stale static band
    // (which here would be CHEAPER than the landed base, silently
    // under-metering the most expensive traffic).
    expect(modelRegionRates(bandedStaged, undefined, BAND_AFTER, 100_001)).toEqual({
      inputPricePerMTok: 4,
      outputPricePerMTok: 20,
      cacheReadPricePerMTok: 0.4,
      cacheWritePricePerMTok: 5,
    })
  })

  it('carries the existing band through when the staged entry omits one', () => {
    const carry = {
      ...MODELS.find((m) => m.id === 'claude-haiku-5-5')!,
      scheduledPricing: {
        effectiveFrom: '2027-01-15T00:00:00Z',
        inputPricePerMTok: 0.08,
        outputPricePerMTok: 0.4,
        cacheReadPricePerMTok: 0.008,
        cacheWritePricePerMTok: 0.1,
      },
    }
    expect(effectiveLongContextPricing(carry, BAND_AFTER)).toBe(carry.longContextPricing)
    expect(modelRegionRates(carry, undefined, BAND_AFTER, 100_001).inputPricePerMTok).toBe(0.5)
  })

  it('ignores an unparseable effectiveFrom for the band too — a typo never switches cards', () => {
    const broken = {
      ...bandedStaged,
      scheduledPricing: { ...bandedStaged.scheduledPricing, effectiveFrom: 'not-a-date' },
    }
    expect(effectiveLongContextPricing(broken, BAND_AFTER)).toBe(broken.longContextPricing)
  })

  it('withEffectivePricing folds the landed band in and strips the schedule', () => {
    const before = withEffectivePricing(bandedStaged, BAND_BEFORE)
    expect(before.longContextPricing).toBe(bandedStaged.longContextPricing)
    expect(before.scheduledPricing).toBeUndefined()

    const after = withEffectivePricing(bandedStaged, BAND_AFTER)
    expect(after.scheduledPricing).toBeUndefined()
    expect(after.inputPricePerMTok).toBe(0.8)
    expect(after.longContextPricing).toEqual(bandedStaged.scheduledPricing.longContextPricing)
  })
})

describe('DeepSeek native cards (V4.1-Flash era)', () => {
  // The 2026-08-16 rise landed and was folded into the base fields
  // (re-verified 2026-08-18). On 2026-09-10 DeepSeek released V4.1-Flash under
  // the new id `deepseek-flash` and CUT the flash card to 0.15/0.6/0.003 —
  // retiring the V4 flash ids, whose legacy names are "temporarily routed" to
  // V4.1 Flash at Flash prices (so `deepseek-v4-flash` carries the SAME card
  // under its old id). A routing of `deepseek-v4-pro` to V4.1 Flash at Flash
  // prices from 2026-09-14T04:00Z was announced and then WITHDRAWN (re-read
  // 2026-09-23: V4 Pro continues "with the billing method remaining
  // unchanged"). Peak is exactly 2× off-peak, which is why it maps onto a
  // multiplier rather than a second rate card.
  const AFTER_OFFPEAK = new Date('2026-08-17T12:00:00Z')
  const AFTER_PEAK = new Date('2026-08-17T02:00:00Z')

  it.each([
    // Pro keeps its own card; flash bills the V4.1 card under BOTH its ids.
    ['deepseek-v4-pro', 0.66, 1.98, 0.022],
    ['deepseek-v4-flash', 0.15, 0.6, 0.003],
    ['deepseek-flash', 0.15, 0.6, 0.003],
  ])('%s bills the landed CN rates', (id, input, output, cacheRead) => {
    const model = MODELS.find((m) => m.id === id)!
    // No STALE staging — a scheduled entry left behind after its instant would
    // keep the freshness gate warning and hide the next real change behind it.
    expect(model.scheduledPricing, id).toBeUndefined()

    const rates = modelRegionRates(model, 'cn', AFTER_OFFPEAK)
    expect(rates.inputPricePerMTok).toBe(input)
    expect(rates.outputPricePerMTok).toBe(output)
    expect(rates.cacheReadPricePerMTok).toBe(cacheRead)
    // DeepSeek charges no cache-write premium — write bills at input.
    expect(rates.cacheWritePricePerMTok).toBe(input)

    // Peak is a multiplier on the off-peak rates, not a second rate card.
    expect(priceMultiplierAt(model, AFTER_OFFPEAK, 'cn')).toBe(1)
    expect(priceMultiplierAt(model, AFTER_PEAK, 'cn')).toBe(2)
  })

  it('keeps deepseek-v4-pro on its own card past the withdrawn 2026-09-14 routing', () => {
    // Announced 2026-09-10 (route to V4.1 Flash at FLASH prices from
    // 2026-09-14 04:00 UTC), then withdrawn: V4 Pro keeps being served with
    // billing unchanged. The Pro card must hold on both sides of that instant.
    const pro = MODELS.find((m) => m.id === 'deepseek-v4-pro')!
    for (const at of ['2026-09-14T03:59:59Z', '2026-09-14T04:00:00Z', '2026-09-23T12:00:00Z']) {
      const rates = modelRegionRates(pro, 'cn', new Date(at))
      expect(rates.inputPricePerMTok, at).toBe(0.66)
      expect(rates.outputPricePerMTok, at).toBe(1.98)
      expect(rates.cacheReadPricePerMTok, at).toBe(0.022)
      expect(rates.cacheWritePricePerMTok, at).toBe(0.66)
    }
    // Peak windows still apply — ×2 in-window, ×1 out.
    expect(priceMultiplierAt(pro, new Date('2026-09-15T02:00:00Z'), 'cn')).toBe(2)
    expect(priceMultiplierAt(pro, new Date('2026-09-15T12:00:00Z'), 'cn')).toBe(1)
    // ...and the US re-host keeps billing DeepInfra's own card.
    const us = modelRegionRates(pro, 'us', new Date('2026-09-15T12:00:00Z'))
    expect(us.inputPricePerMTok).toBe(1.3)
    expect(us.outputPricePerMTok).toBe(2.6)
    expect(us.cacheReadPricePerMTok).toBe(0.1)
  })

  it('prices the US re-host off its own card, not the CN one', () => {
    // DeepInfra sets its own prices and moves them independently: the CN rise
    // never touched them, and DeepInfra's own 2026-09-06 cut to
    // DeepSeek-V4-Flash-0731 (0.08 → 0.06 input, 0.016 → 0.015 cache read)
    // moved nothing on the native card. Asserted against the host's own rates
    // rather than "unchanged over time", which is vacuous now that the rise is
    // folded into the base fields.
    const us = {
      'deepseek-v4-pro': { input: 1.3, output: 2.6, cacheRead: 0.1 },
      'deepseek-v4-flash': { input: 0.06, output: 0.18, cacheRead: 0.015 },
    } as const
    for (const [id, expected] of Object.entries(us)) {
      const model = MODELS.find((m) => m.id === id)!
      const rates = modelRegionRates(model, 'us', AFTER_OFFPEAK)
      expect(rates.inputPricePerMTok, id).toBe(expected.input)
      expect(rates.outputPricePerMTok, id).toBe(expected.output)
      expect(rates.cacheReadPricePerMTok, id).toBe(expected.cacheRead)
      // ...and they are a different card from the native one, not a copy of it.
      expect(rates.inputPricePerMTok, id).not.toBe(model.inputPricePerMTok)
    }
  })

  it('does not apply the CN peak surcharge to the US re-host', () => {
    // DeepInfra has no peak pricing. Charging DeepSeek's Beijing-hours 2× on
    // top of its flat card would over-bill every US turn in those windows.
    for (const id of ['deepseek-v4-pro', 'deepseek-v4-flash']) {
      const model = MODELS.find((m) => m.id === id)!
      expect(priceMultiplierAt(model, AFTER_PEAK, 'us')).toBe(1)
      expect(priceMultiplierAt(model, AFTER_PEAK, 'cn')).toBe(2)
      // Region omitted → the model's OWN default, so the answer differs per
      // model: Pro defaults to native CN and takes the surcharge, Flash
      // defaults to the US re-host and never does.
      const expected = model.regions![0] === 'cn' ? 2 : 1
      expect(priceMultiplierAt(model, AFTER_PEAK)).toBe(expected)
    }
  })
})

describe('effectiveModelRegion', () => {
  it('answers a region for an EMPTY regions list, the way an omitted one does', () => {
    // The declared return type is `string` and every caller feeds the result
    // into a lookup that a `undefined` silently changes the meaning of: the
    // dispatch key becomes `<provider>-undefined`, and `regionPricing[undefined]`
    // resolves nothing. The catalog's own `?? ['us']` already says an omitted
    // list means the platform default, and an empty list omits one too.
    const model = { ...MODELS[0]!, regions: [] as string[] }

    expect(effectiveModelRegion(model, undefined)).toBe('us')
    // A requested region cannot be honoured either — the list offers none — so
    // the answer is the same default rather than the request.
    expect(effectiveModelRegion(model, 'cn')).toBe('us')
  })

  it('keeps the first listed region as the default, and honours a listed request', () => {
    const model = { ...MODELS[0]!, regions: ['cn', 'us'] }

    expect(effectiveModelRegion(model, undefined)).toBe('cn')
    expect(effectiveModelRegion(model, 'us')).toBe('us')
    // An unlisted region falls back to the default.
    expect(effectiveModelRegion(model, 'eu')).toBe('cn')
  })
})

describe('priceMultiplierAt (peak-hour pricing)', () => {
  const peakModel = {
    // Stripped to a bare native model: this block tests the peak-window
    // arithmetic in isolation, so it must not depend on where a staged price
    // change sits relative to these fixture dates, nor on which region the
    // catalog currently defaults to (a default region with a regionPricing
    // override prices off that host's card and never takes a native surcharge).
    ...(({ scheduledPricing: _s, regionPricing: _r, regions: _g, ...rest }) => rest)(
      MODELS.find((m) => m.id === 'deepseek-v4-flash')!,
    ),
    peakPricing: {
      windows: [
        { startMinuteUtc: 60, endMinuteUtc: 240 }, // 01:00–04:00 UTC
        { startMinuteUtc: 360, endMinuteUtc: 600 }, // 06:00–10:00 UTC
      ],
      multiplier: 2,
    },
  }

  it('returns the multiplier inside a peak window and 1 outside', () => {
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T00:30:00Z'))).toBe(1)
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T01:00:00Z'))).toBe(2)
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T03:59:00Z'))).toBe(2)
    // Half-open: the end minute itself is off-peak.
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T04:00:00Z'))).toBe(1)
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T07:00:00Z'))).toBe(2)
    expect(priceMultiplierAt(peakModel, new Date('2026-07-20T10:00:00Z'))).toBe(1)
  })

  it('supports windows that wrap midnight', () => {
    const wrap = {
      ...peakModel,
      peakPricing: { windows: [{ startMinuteUtc: 1380, endMinuteUtc: 120 }], multiplier: 1.5 }, // 23:00–02:00
    }
    expect(priceMultiplierAt(wrap, new Date('2026-07-20T23:30:00Z'))).toBe(1.5)
    expect(priceMultiplierAt(wrap, new Date('2026-07-20T01:00:00Z'))).toBe(1.5)
    expect(priceMultiplierAt(wrap, new Date('2026-07-20T02:00:00Z'))).toBe(1)
    expect(priceMultiplierAt(wrap, new Date('2026-07-20T12:00:00Z'))).toBe(1)
  })

  it('returns 1 for models without peak pricing and for unknown models', () => {
    const flat = MODELS.find((m) => m.id === 'claude-sonnet-5')!
    expect(priceMultiplierAt(flat, new Date('2026-07-20T02:00:00Z'))).toBe(1)
    expect(priceMultiplierAt(undefined, new Date('2026-07-20T02:00:00Z'))).toBe(1)
  })

  it('honors peak windows a scheduled change introduces, only from its instant', () => {
    // A model that is flat today and gains peak windows at the staged instant,
    // with no edit landed at the switch. (DeepSeek's 2026-08-16 rise was the
    // real case; it has since landed and is folded into the catalog, so the
    // mechanism is exercised on a fixture rather than a live entry.)
    const flat = MODELS.find((m) => m.id === 'claude-sonnet-5')!
    const gaining = {
      ...flat,
      peakPricing: undefined,
      scheduledPricing: {
        effectiveFrom: '2026-08-16T16:00:00Z',
        inputPricePerMTok: 1,
        outputPricePerMTok: 2,
        cacheReadPricePerMTok: 0.1,
        cacheWritePricePerMTok: 1,
        peakPricing: {
          windows: [{ startMinuteUtc: 60, endMinuteUtc: 240 }],
          multiplier: 2,
        },
      },
    }
    // 02:00 UTC is inside the staged 01:00–04:00 window on both dates.
    expect(priceMultiplierAt(gaining, new Date('2026-08-16T02:00:00Z'))).toBe(1)
    expect(priceMultiplierAt(gaining, new Date('2026-08-17T02:00:00Z'))).toBe(2)
    // Off-peak after the switch is still flat.
    expect(priceMultiplierAt(gaining, new Date('2026-08-17T12:00:00Z'))).toBe(1)
  })

  it('restricts a window to its declared UTC weekdays', () => {
    const weekdaysOnly = {
      ...peakModel,
      peakPricing: {
        windows: [{ startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: [1, 2, 3, 4, 5] }],
        multiplier: 2,
      },
    }
    // 2026-08-17 is a Monday, 2026-08-22/23 the following Saturday/Sunday.
    expect(priceMultiplierAt(weekdaysOnly, new Date('2026-08-17T02:00:00Z'))).toBe(2)
    expect(priceMultiplierAt(weekdaysOnly, new Date('2026-08-21T02:00:00Z'))).toBe(2)
    expect(priceMultiplierAt(weekdaysOnly, new Date('2026-08-22T02:00:00Z'))).toBe(1)
    expect(priceMultiplierAt(weekdaysOnly, new Date('2026-08-23T02:00:00Z'))).toBe(1)
    // An empty or absent day list still means every day.
    const everyDay = {
      ...peakModel,
      peakPricing: {
        windows: [{ startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: [] }],
        multiplier: 2,
      },
    }
    expect(priceMultiplierAt(everyDay, new Date('2026-08-22T02:00:00Z'))).toBe(2)
  })

  it('matches a wrapping window against the day it STARTED on', () => {
    // A Friday-only 23:00–02:00 window is still peak at 00:30 on Saturday: the
    // tail belongs to Friday's window, and reading the clock's day instead
    // would end the window at midnight and start a phantom one on Thursday.
    const wrap = {
      ...peakModel,
      peakPricing: {
        windows: [{ startMinuteUtc: 1380, endMinuteUtc: 120, daysOfWeekUtc: [5] }],
        multiplier: 2,
      },
    }
    expect(priceMultiplierAt(wrap, new Date('2026-08-21T23:30:00Z'))).toBe(2) // Fri
    expect(priceMultiplierAt(wrap, new Date('2026-08-22T00:30:00Z'))).toBe(2) // Sat tail
    expect(priceMultiplierAt(wrap, new Date('2026-08-22T23:30:00Z'))).toBe(1) // Sat head
    expect(priceMultiplierAt(wrap, new Date('2026-08-21T00:30:00Z'))).toBe(1) // Fri tail
  })

  it('Chinese public holidays bill off-peak on every DeepSeek model with peak pricing', () => {
    // 2026-09-25 (Fri) is 中秋节 and 2026-10-01 (Thu) 国庆节 — weekday peak hours
    // DeepSeek bills off-peak. The day before each is an ordinary peak weekday.
    const peakModels = MODELS.filter((m) => m.peakPricing)
    expect(peakModels.map((m) => m.id).sort()).toEqual([
      'deepseek-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ])
    for (const model of peakModels) {
      expect(priceMultiplierAt(model, new Date('2026-09-24T02:00:00Z'), 'cn'), model.id).toBe(2)
      expect(priceMultiplierAt(model, new Date('2026-09-25T02:00:00Z'), 'cn'), model.id).toBe(1)
      expect(priceMultiplierAt(model, new Date('2026-09-25T07:00:00Z'), 'cn'), model.id).toBe(1)
      expect(priceMultiplierAt(model, new Date('2026-10-01T02:00:00Z'), 'cn'), model.id).toBe(1)
      expect(priceMultiplierAt(model, new Date('2026-10-08T02:00:00Z'), 'cn'), model.id).toBe(2)
    }
  })

  it('an excluded date is matched against the day a wrapping window STARTED', () => {
    const model = {
      id: 'x',
      provider: 'p',
      peakPricing: {
        windows: [{ startMinuteUtc: 23 * 60, endMinuteUtc: 2 * 60 }],
        multiplier: 3,
        excludedDatesUtc: ['2026-01-10'],
      },
    } as unknown as Parameters<typeof priceMultiplierAt>[0]
    // the 01:00 tail on the 11th belongs to the window that started on the (excluded) 10th
    expect(priceMultiplierAt(model, new Date('2026-01-11T01:00:00Z'))).toBe(1)
    // the window starting on the 11th is not excluded
    expect(priceMultiplierAt(model, new Date('2026-01-11T23:30:00Z'))).toBe(3)
  })

  it('the DeepSeek catalog entries carry the rate card’s live peak windows', () => {
    // Live on the provider's own card since 2026-08-16T16:00Z and re-read there
    // 2026-08-31: "Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday
    // through Friday (all other hours are off-peak)", peak billing exactly 2×
    // off-peak. The day qualifier appeared between 2026-08-18 and 2026-08-31;
    // dropping it bills a 2× on weekend hours DeepSeek prices off-peak. These
    // windows must never be pre-wired ahead of the card either — that
    // over-billed every peak-window turn on the free-tier default model for
    // weeks.
    for (const id of ['deepseek-v4-pro', 'deepseek-v4-flash']) {
      const model = MODELS.find((m) => m.id === id)!
      expect(model.peakPricing, id).toEqual({
        windows: [
          { startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeekUtc: [1, 2, 3, 4, 5] },
          { startMinuteUtc: 360, endMinuteUtc: 600, daysOfWeekUtc: [1, 2, 3, 4, 5] },
        ],
        multiplier: 2,
        // "…excluding Chinese public holidays" (card re-read 2026-09-23)
        excludedDatesUtc: expect.arrayContaining(['2026-09-25', '2026-10-01', '2026-10-07']),
        // the provider's sentence, re-read by check-model-freshness every run
        rule: {
          url: 'https://api-docs.deepseek.com/quick_start/pricing',
          text: expect.stringContaining('excluding Chinese public holidays'),
        },
      })
      // The surcharge is the NATIVE host's — the US re-host card is flat.
      expect(priceMultiplierAt(model, new Date('2026-08-17T02:00:00Z'), 'cn'), id).toBe(2)
      expect(priceMultiplierAt(model, new Date('2026-08-17T12:00:00Z'), 'cn'), id).toBe(1)
      expect(priceMultiplierAt(model, new Date('2026-08-17T02:00:00Z'), 'us'), id).toBe(1)
      // ...and it is off on the weekend, at an hour that is peak on a weekday.
      expect(priceMultiplierAt(model, new Date('2026-08-22T02:00:00Z'), 'cn'), id).toBe(1)
      expect(priceMultiplierAt(model, new Date('2026-08-23T07:00:00Z'), 'cn'), id).toBe(1)
    }
  })
})

// ---------------------------------------------------------------------------
// Model families — one generation per family is selectable
// ---------------------------------------------------------------------------

/**
 * A model's FAMILY: its provider plus the alphabetic id prefix before the first
 * version number, with the version parsed segment-wise (`qwen3.8-max` →
 * `alibaba|qwen` @ [3, 8]). Same rule as the workspace freshness gate
 * (`scripts/check-model-freshness.mjs`), so "we never care about the older
 * generation" means the same thing in the catalog and in the drift report.
 *
 * A minor version may be separated by `.` OR `-`, because Anthropic writes its
 * ids the second way: `claude-fable-5-1` is 5.1, not a variant of 5. Parsing
 * only `.` collapsed the two onto the same version — which is exactly how
 * `claude-fable-5` → `claude-fable-5-1` read as a sideways move rather than a
 * newer generation when 5.1 shipped 2026-09-01. The trailing-segment rule is
 * unchanged for dated ids (`claude-haiku-4-5-20251001` → [4, 5, 20251001],
 * still the newest of its family) and for every non-Anthropic id, where a `-`
 * is followed by a word (`gpt-5.6-sol`, `deepseek-v4-pro`) and so never
 * matches.
 */
const parseFamily = (provider: string, id: string): { key: string; version: number[] } | null => {
  // `-<digits>` counts as a minor/date segment only when delimited by `-` or end
  // of string, so parameter-size tokens like `-35b` in `qwen4-35b-a3b` or `-2.4t`
  // are never misread as version `.35` / `.2`.
  const match = /^(.*?)(\d+(?:\.\d+|-\d+(?=$|-))*)/.exec(id.toLowerCase())
  if (!match) return null
  return { key: `${provider}|${match[1]}`, version: match[2].split(/[.-]/).map(Number) }
}

const cmpVersion = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1)
    if (d) return d
  }
  return 0
}

/**
 * Selectable pairs that SHARE a family key at different versions on purpose,
 * because the older id is a different TIER with no newer equivalent — hiding it
 * would leave the provider without that tier. Each entry is a deliberate,
 * reviewed exception; anything else must carry `supersededBy`.
 */
const INTENTIONAL_FAMILY_OVERLAPS: { older: string; newer: string; why: string }[] = [
  // No gemini-helium row: an id without a version number has no family key
  // (`parseFamily` returns null), so it is never compared against another
  // generation here. gemini-3.1-pro-preview still stays for the same-tier
  // reason — helium is the flash tier at $1.50/$7.50, not a pro successor.
  {
    older: 'gemini-3.1-pro-preview',
    newer: 'gemini-4-carbon',
    why:
      "Google's only pro-tier id ($2/$12); carbon is the flagship-reasoning tier at " +
      '$4/$20 (superseding argon), not a pro successor — hiding pro would leave no mid-price Google option.',
  },
  {
    older: 'gemini-3.1-pro-preview',
    newer: 'gemini-4-neon',
    why:
      "Google's only pro-tier id ($2/$12); neon is the mid frontier tier at $3/$15 " +
      '(between helium and carbon), not a pro successor — hiding pro would leave ' +
      'no mid-price Google option.',
  },
  // kimi-k3.2-flash is Kimi's FIRST Flash tier, a new line beside the flagship
  // rather than a newer generation of it: the quickstart says it "complements
  // rather than replaces K3.1 Pro" (K3.1 Pro stays stronger for planning and
  // review), so the K3.1 pair keeps the flagship tier and flash keeps the
  // cheap tier ($0.30/$1.20). All three stay selectable.
  {
    older: 'kimi-k3.1-pro',
    newer: 'kimi-k3.2-flash',
    why:
      "Moonshot's flagship tier ($2/$10); K3.2 Flash is the new cheap Flash tier " +
      '($0.30/$1.20) that complements it, not a pro successor — hiding pro would leave no flagship.',
  },
  {
    older: 'kimi-k3.1-pro-highspeed',
    newer: 'kimi-k3.2-flash',
    why:
      "Moonshot's flagship speed tier ($4/$20); K3.2 Flash is the new cheap Flash " +
      'tier ($0.30/$1.20), not a highspeed successor.',
  },
  {
    older: 'qwen3-coder-plus',
    newer: 'qwen4-max',
    why: 'Coding specialist with no newer coder id — a distinct tier, not an older max.',
  },
  {
    older: 'qwen3-coder-plus',
    newer: 'qwen4-35b-a3b',
    why: 'Coding specialist with no newer coder id — qwen4-35b-a3b is a general-purpose MoE tier.',
  },
  {
    older: 'qwen3.8-flash',
    newer: 'qwen4-max',
    why:
      "Alibaba's cheap general-purpose tier ($0.15/$0.47, cn-only) — qwen4-max is the " +
      'flagship ($1.5/$4.5), not a flash successor; hiding flash would leave no cheap Qwen.',
  },
  {
    older: 'qwen3.8-flash',
    newer: 'qwen4-35b-a3b',
    why: 'Proprietary Qwen3.8 Flash tier vs open-weight Qwen4 35B-A3B sparse MoE tier — distinct product lines.',
  },
  {
    older: 'qwen3-coder-plus',
    newer: 'qwen3.8-flash',
    why:
      'Same coder-specialist exception. qwen3.8-flash is a general-purpose cheap tier ' +
      '(it is what ended coder-plus being the ONLY cheap Alibaba tier), not a coder id.',
  },
  {
    older: 'gpt-6.2-sol',
    newer: 'gpt-6.3-astra',
    why:
      "OpenAI's coding & agentic tier ($2/$10); GPT-6.3 ships no sol-tier id — " +
      'astra is the flagship tier ($8/$40).',
  },
  {
    older: 'gpt-6.2-sol',
    newer: 'gpt-6.3-astra-healthcare',
    why:
      "OpenAI's coding & agentic tier ($2/$10); GPT-6.3 ships no sol-tier id — " +
      'astra-healthcare is a specialized flagship healthcare configuration ($8/$40).',
  },
  {
    older: 'gpt-6.1-terra',
    newer: 'gpt-6.3-astra',
    why:
      "OpenAI's balanced tier ($1/$5); GPT-6.3 ships no terra-tier id — " +
      'astra is the flagship tier ($8/$40).',
  },
  {
    older: 'gpt-6.1-terra',
    newer: 'gpt-6.3-astra-healthcare',
    why:
      "OpenAI's balanced tier ($1/$5); GPT-6.3 ships no terra-tier id — " +
      'astra-healthcare is a specialized flagship healthcare configuration ($8/$40).',
  },
  {
    older: 'gpt-6.1-terra',
    newer: 'gpt-6.2-sol',
    why:
      "OpenAI's balanced tier ($1/$5); GPT-6.2 ships no terra-tier id — " +
      'sol is the coding & agentic tier ($2/$10).',
  },
  {
    older: 'gpt-6-luna',
    newer: 'gpt-6.3-astra',
    why: "OpenAI's cheap tier ($0.10/$0.50); GPT-6.3 ships no luna-tier id.",
  },
  {
    older: 'gpt-6-luna',
    newer: 'gpt-6.3-astra-healthcare',
    why:
      "OpenAI's cheap tier ($0.10/$0.50); GPT-6.3 ships no luna-tier id — " +
      'astra-healthcare is a specialized flagship healthcare configuration ($8/$40).',
  },
  {
    older: 'gpt-6-luna',
    newer: 'gpt-6.2-sol',
    why: "OpenAI's cheap tier ($0.10/$0.50); GPT-6.2 ships no luna-tier id.",
  },
  {
    older: 'gpt-6-luna',
    newer: 'gpt-6.1-terra',
    why:
      "OpenAI's cheap tier ($0.10/$0.50); GPT-6.1 ships no luna-tier id — " +
      'terra is the balanced tier ($1/$5).',
  },
  {
    older: 'minimax-m3.1-flash',
    newer: 'minimax-m4',
    why:
      "MiniMax's cheap always-thinking tier ($0.15/$0.60) that retired M2.x " +
      'plan traffic routes to; M4 is the flagship ($0.80/$3.10), not a flash ' +
      'successor — hiding flash would leave no cheap MiniMax tier.',
  },
  {
    older: 'glm-5.3-flash',
    newer: 'glm-5.4',
    why:
      "Zhipu's cheap general-purpose tier ($0.15/$0.50); GLM-5.4 is the flagship " +
      '($1.40/$4.40), not a flash successor — hiding flash would leave no cheap Zhipu tier.',
  },
  {
    older: 'glm-5.3-flashx',
    newer: 'glm-5.4',
    why:
      "Zhipu's high-speed cheap tier ($0.37/$1.25); GLM-5.4 is the flagship " +
      '($1.40/$4.40), not a flashx successor.',
  },
]

describe('model families', () => {
  const selectable = MODELS.filter(isSelectableModel)

  it('never offers two generations of the same family', () => {
    const allowed = new Set(INTENTIONAL_FAMILY_OVERLAPS.map((o) => `${o.older}|${o.newer}`))
    for (const a of selectable) {
      for (const b of selectable) {
        if (a.id === b.id) continue
        const famA = parseFamily(a.provider, a.id)
        const famB = parseFamily(b.provider, b.id)
        if (!famA || !famB || famA.key !== famB.key) continue
        if (cmpVersion(famB.version, famA.version) <= 0) continue
        // b is a strictly newer generation of a's family: a must be marked
        // `supersededBy` unless it is a documented different-tier exception.
        expect(
          allowed.has(`${a.id}|${b.id}`),
          `${a.id} is an older generation than ${b.id} — set supersededBy on it, ` +
            'or add a reviewed entry to INTENTIONAL_FAMILY_OVERLAPS explaining the tier split',
        ).toBe(true)
      }
    }
  })

  it('keeps every documented overlap real (both ids still selectable)', () => {
    // A stale exception would silently re-permit a genuine older generation.
    for (const overlap of INTENTIONAL_FAMILY_OVERLAPS) {
      expect(MODEL_IDS.has(overlap.older), overlap.older).toBe(true)
      expect(MODEL_IDS.has(overlap.newer), overlap.newer).toBe(true)
    }
  })

  it('leaves every provider with at least one selectable model', () => {
    for (const provider of new Set(MODELS.filter((m) => !m.disabled).map((m) => m.provider))) {
      expect(
        selectable.some((m) => m.provider === provider),
        provider,
      ).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// Supersedence
// ---------------------------------------------------------------------------

describe('supersededBy', () => {
  const superseded = MODELS.filter((m) => m.supersededBy)

  it('points at an existing, selectable model from the same provider', () => {
    expect(superseded.length).toBeGreaterThan(0)
    for (const model of superseded) {
      const successor = getModel(model.supersededBy as string)
      expect(successor, `${model.id} → ${model.supersededBy}`).toBeDefined()
      expect(successor!.id, model.id).not.toBe(model.id)
      expect(successor!.provider, model.id).toBe(model.provider)
      // One hop only: a chain would leave a saved selection pointing at another
      // unselectable model.
      expect(isSelectableModel(successor!), `${model.id} → ${successor!.id}`).toBe(true)
    }
  })

  it('is a newer (or same-major retired replacement) generation of the same family', () => {
    for (const model of superseded) {
      const successor = getModel(model.supersededBy as string)!
      const famOld = parseFamily(model.provider, model.id)
      const famNew = parseFamily(successor.provider, successor.id)
      if (!famOld || !famNew || famOld.key !== famNew.key) continue // cross-line successor (e.g. a renamed family)
      const diff = cmpVersion(famNew.version, famOld.version)
      // Same-major replacement (e.g. gemini-4-argon → gemini-4-carbon, where the
      // vendor deprecated and auto-routed the earlier same-major name) is valid
      // when deprecatedAt is declared; backwards supersedence is never allowed.
      if (diff === 0 && model.deprecatedAt) continue
      expect(diff, `${model.id} → ${successor.id}`).toBeGreaterThan(0)
    }
  })

  it('keeps superseded models priceable and resolvable by id', () => {
    for (const model of superseded) {
      const found = getModel(model.id)
      expect(found, model.id).toBeDefined()
      expect(found!.inputPricePerMTok, model.id).toBeGreaterThan(0)
      expect(found!.outputPricePerMTok, model.id).toBeGreaterThan(0)
    }
  })

  it('makes exactly the older generations non-selectable', () => {
    // The user-visible contract: these ids no longer appear in the `/model`
    // picker. Listed explicitly so removing one is a deliberate edit.
    const expected: Record<string, string> = {
      'claude-fable-5-1': 'claude-fable-5-2',
      'claude-fable-5': 'claude-fable-5-2',
      'claude-opus-5-5': 'claude-opus-5-6',
      'claude-opus-5': 'claude-opus-5-6',
      'claude-opus-4-8': 'claude-opus-5-6',
      'claude-opus-4-7': 'claude-opus-5-6',
      'claude-opus-4-6': 'claude-opus-5-6',
      'claude-sonnet-5-5': 'claude-sonnet-5-6',
      'claude-sonnet-5': 'claude-sonnet-5-6',
      'claude-sonnet-4-6': 'claude-sonnet-5-6',
      'claude-haiku-4-5-20251001': 'claude-haiku-5-5',
      'gpt-6.2-astra': 'gpt-6.3-astra',
      'gpt-6-astra': 'gpt-6.3-astra',
      'gpt-6.1-sol': 'gpt-6.2-sol',
      'gpt-6-sol': 'gpt-6.2-sol',
      'gpt-5.6-sol': 'gpt-6.2-sol',
      'gpt-5.6-terra': 'gpt-6.1-terra',
      'gpt-5.6-luna': 'gpt-6-luna',
      'gpt-5.5': 'gpt-6.2-sol',
      'gpt-5.4': 'gpt-6.2-sol',
      'gpt-5.4-mini': 'gpt-6-luna',
      'gemini-4-argon': 'gemini-4-carbon',
      'gemini-4-hydrogen': 'gemini-helium',
      'gemini-3.5-flash': 'gemini-helium',
      'gemini-3.6-flash': 'gemini-helium',
      'gemini-3.7-flash': 'gemini-helium',
      'gemini-3.8-flash': 'gemini-helium',
      'grok-4.6': 'grok-4.7',
      'grok-4.5': 'grok-4.7',
      'grok-4.3': 'grok-4.7',
      'kimi-k3': 'kimi-k3.1-pro',
      'kimi-k2.7-code': 'kimi-k3.2-flash',
      'kimi-k2.6': 'kimi-k3.1-pro',
      'kimi-k2.5': 'kimi-k3.1-pro',
      'minimax-m3': 'minimax-m4',
      'minimax-m2.7': 'minimax-m3.1-flash',
      'minimax-m2.5': 'minimax-m3.1-flash',
      'qwen3.7-max': 'qwen4-max',
      'qwen3.8-max': 'qwen4-max',
      'glm-5.3': 'glm-5.4',
      'glm-5.2': 'glm-5.4',
      'glm-5': 'glm-5.4',
    }
    expect(Object.fromEntries(superseded.map((m) => [m.id, m.supersededBy]))).toEqual(expected)
    for (const [older, newer] of Object.entries(expected)) {
      expect(MODEL_IDS.has(older), older).toBe(false)
      expect(MODEL_IDS.has(newer), newer).toBe(true)
    }
  })
})

describe('resolveSelectableModelId', () => {
  it('forwards a superseded id to its successor', () => {
    expect(resolveSelectableModelId('qwen3.7-max')).toBe('qwen4-max')
    expect(resolveSelectableModelId('qwen3.8-max')).toBe('qwen4-max')
    expect(resolveSelectableModelId('claude-opus-4-6')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-opus-5-5')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-fable-5-1')).toBe('claude-fable-5-2')
    expect(resolveSelectableModelId('gemini-4-argon')).toBe('gemini-4-carbon')
    expect(resolveSelectableModelId('gpt-6.2-astra')).toBe('gpt-6.3-astra')
    expect(resolveSelectableModelId('gpt-6-astra')).toBe('gpt-6.3-astra')
    expect(resolveSelectableModelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-6')
    expect(resolveSelectableModelId('claude-sonnet-4-6')).toBe('claude-sonnet-5-6')
  })

  it('carries claude-sonnet-5-6 with verified pricing, effort levels, and request flags', () => {
    // Anthropic's model page, pricing page, effort page and migration guide
    // (2026-12-21), read again live through its Models API: all five effort
    // levels, adaptive thinking only, image input, web search.
    const sonnet = getModel('claude-sonnet-5-6')
    expect(sonnet).toMatchObject({
      id: 'claude-sonnet-5-6',
      provider: 'anthropic',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportsThinking: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      // The API default: one level below Sonnet 5.5's `high`.
      defaultEffortLevel: 'medium',
      rejectsTemperature: true,
      rejectsForcedToolChoice: true,
      supportsVision: true,
      supportsPromptCaching: true,
      supportsTools: true,
      webSearchToolType: 'web_search_20260209',
      webSearchPricePer1k: 10,
      inputPricePerMTok: 2,
      outputPricePerMTok: 10,
      // Cache hits are 0.05× input here, not the fleet's 0.1×.
      cacheReadPricePerMTok: 0.1,
      cacheWritePricePerMTok: 2.5,
      knowledgeCutoff: '2026-10-01',
    })
    // A native-effort model: no budget map (budget_tokens 400s on it), and
    // no fast mode or long-context band on the pricing page.
    expect(sonnet!.effortBudgetTokens).toBeUndefined()
    expect(sonnet!.fastPricing).toBeUndefined()
    expect(sonnet!.longContextPricing).toBeUndefined()
    expect(sonnet!.deprecatedAt).toBeUndefined()
    expect(sonnet!.supersededBy).toBeUndefined()
    expect(isSelectableModel(sonnet!)).toBe(true)
    expect(MODEL_IDS.has('claude-sonnet-5-6')).toBe(true)
  })

  it('resolves the Claude Sonnet line to claude-sonnet-5-6 in one hop', () => {
    // Anthropic released Sonnet 5.6 on 2026-12-21; it succeeds Sonnet 5.5,
    // which had succeeded Sonnet 5 and Sonnet 4.6. Every older id names the
    // SELECTABLE model, never another superseded one, and each stays
    // resolvable by id with its own prices.
    expect(resolveSelectableModelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-6')
    expect(resolveSelectableModelId('claude-sonnet-5')).toBe('claude-sonnet-5-6')
    expect(resolveSelectableModelId('claude-sonnet-4-6')).toBe('claude-sonnet-5-6')
    expect(isSelectableModel(getModel('claude-sonnet-5-5')!)).toBe(false)
    expect(getModel('claude-sonnet-5-5')!.deprecatedAt).toBe('2026-12-21')
    // Sonnet 4.6 keeps its own, higher list price ($3/$15).
    expect(getModel('claude-sonnet-4-6')!.inputPricePerMTok).toBe(3)
  })

  it('carries claude-opus-5-6 with verified pricing, effort levels, and request flags', () => {
    // Anthropic's model page, pricing page, effort page, fast-mode page and
    // migration guide (2026-12-21), read again live through its Models API and
    // the Messages API: all five effort levels, adaptive thinking only, image
    // input, web search; a forced tool choice and a temperature both refused.
    const opus = getModel('claude-opus-5-6')
    expect(opus).toMatchObject({
      id: 'claude-opus-5-6',
      provider: 'anthropic',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportsThinking: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      // The API default, as on Opus 5.5.
      defaultEffortLevel: 'medium',
      rejectsTemperature: true,
      rejectsForcedToolChoice: true,
      supportsVision: true,
      supportsPromptCaching: true,
      supportsTools: true,
      webSearchToolType: 'web_search_20260209',
      webSearchPricePer1k: 10,
      inputPricePerMTok: 4,
      outputPricePerMTok: 20,
      // Cache hits are 0.05× input here, not the fleet's 0.1×.
      cacheReadPricePerMTok: 0.2,
      cacheWritePricePerMTok: 5,
      knowledgeCutoff: '2026-10-01',
    })
    // A native-effort model: no budget map (budget_tokens 400s on it), no
    // long-context band, and NO fast mode on the Claude API — `speed: "fast"`
    // is refused for this id, where Opus 5.5 carries a fast card.
    expect(opus!.effortBudgetTokens).toBeUndefined()
    expect(opus!.fastPricing).toBeUndefined()
    expect(opus!.longContextPricing).toBeUndefined()
    expect(opus!.deprecatedAt).toBeUndefined()
    expect(opus!.supersededBy).toBeUndefined()
    expect(isSelectableModel(opus!)).toBe(true)
    expect(MODEL_IDS.has('claude-opus-5-6')).toBe(true)
  })

  it('resolves the Claude Opus line to claude-opus-5-6 in one hop', () => {
    // Anthropic released Opus 5.6 on 2026-12-21; it succeeds Opus 5.5, which
    // had succeeded Opus 5 and Opus 4.6–4.8. Every older id names the
    // SELECTABLE model, never another superseded one, and each stays
    // resolvable by id with its own prices.
    expect(resolveSelectableModelId('claude-opus-5-5')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-opus-5')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-opus-4-8')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-opus-4-7')).toBe('claude-opus-5-6')
    expect(resolveSelectableModelId('claude-opus-4-6')).toBe('claude-opus-5-6')
    expect(isSelectableModel(getModel('claude-opus-5-5')!)).toBe(false)
    expect(getModel('claude-opus-5-5')!.deprecatedAt).toBe('2026-12-21')
    // Opus 5.5 keeps its own price card and fast mode.
    expect(getModel('claude-opus-5-5')!.inputPricePerMTok).toBe(4)
    expect(getModel('claude-opus-5-5')!.fastPricing).toBeDefined()
    // The older Opus generations keep their own, higher list price ($5/$25).
    expect(getModel('claude-opus-4-6')!.inputPricePerMTok).toBe(5)
  })

  it('carries gemini-helium with verified pricing, effort levels, and request flags', () => {
    // Google's model page, pricing page and thinking guide (2026-12-18), plus
    // the live probe through the bond: every level served, a sixth refused, a
    // forced tool call and temperature 0 served.
    const helium = getModel('gemini-helium')
    expect(helium).toMatchObject({
      id: 'gemini-helium',
      provider: 'google',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      supportedEffortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      defaultEffortLevel: 'high',
      supportsVision: true,
      supportsPromptCaching: true,
      supportsTools: true,
      webSearchToolType: 'google_search',
      webSearchPricePer1k: 14,
      inputPricePerMTok: 1.5,
      outputPricePerMTok: 7.5,
      cacheReadPricePerMTok: 0.075,
      cacheWritePricePerMTok: 1.5,
      knowledgeCutoff: '2026-03-01',
    })
    expect(helium!.rejectsTemperature).toBeUndefined()
    expect(helium!.rejectsForcedToolChoice).toBeUndefined()
    expect(helium!.toolsRequireReasoningOff).toBeUndefined()
    expect(isSelectableModel(helium!)).toBe(true)
  })

  it('resolves the Gemini flash line to gemini-helium in one hop', () => {
    // Google's changelog (2026-12-18): Helium succeeds gemini-4-hydrogen, which
    // had succeeded 3.5–3.8 Flash. Every older id names the SELECTABLE model,
    // never another superseded one.
    expect(resolveSelectableModelId('gemini-4-hydrogen')).toBe('gemini-helium')
    for (const id of [
      'gemini-3.5-flash',
      'gemini-3.6-flash',
      'gemini-3.7-flash',
      'gemini-3.8-flash',
    ]) {
      expect(resolveSelectableModelId(id), id).toBe('gemini-helium')
    }
    expect(isSelectableModel(getModel('gemini-4-hydrogen')!)).toBe(false)
  })

  it('carries gpt-6.3-astra with verified pricing, effort levels, and temperature flag', () => {
    const astra = getModel('gpt-6.3-astra')
    expect(astra).toMatchObject({
      id: 'gpt-6.3-astra',
      provider: 'openai',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffortLevel: 'medium',
      rejectsTemperature: true,
      supportsVision: true,
      supportsPromptCaching: true,
      supportsTools: true,
      webSearchToolType: 'web_search',
      webSearchPricePer1k: 10,
      codeExecutionToolType: 'code_interpreter',
      inputPricePerMTok: 8,
      outputPricePerMTok: 40,
      cacheReadPricePerMTok: 0.4,
      cacheWritePricePerMTok: 10,
      knowledgeCutoff: '2026-05-18',
    })
    expect(astra!.rejectsForcedToolChoice).toBeUndefined()
    expect(astra!.toolsRequireReasoningOff).toBeUndefined()
  })

  it('carries gpt-6.3-astra-healthcare with verified pricing, effort levels, and temperature flag', () => {
    const healthcare = getModel('gpt-6.3-astra-healthcare')
    expect(healthcare).toMatchObject({
      id: 'gpt-6.3-astra-healthcare',
      provider: 'openai',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffortLevel: 'medium',
      rejectsTemperature: true,
      supportsVision: true,
      supportsPromptCaching: true,
      supportsTools: true,
      webSearchToolType: 'web_search',
      webSearchPricePer1k: 10,
      codeExecutionToolType: 'code_interpreter',
      inputPricePerMTok: 8,
      outputPricePerMTok: 40,
      cacheReadPricePerMTok: 0.4,
      cacheWritePricePerMTok: 10,
      knowledgeCutoff: '2026-05-18',
    })
    expect(healthcare!.rejectsForcedToolChoice).toBeUndefined()
    expect(healthcare!.toolsRequireReasoningOff).toBeUndefined()
    expect(MODEL_IDS.has('gpt-6.3-astra-healthcare')).toBe(true)
    expect(resolveSelectableModelId('gpt-6.3-astra-healthcare')).toBe('gpt-6.3-astra-healthcare')
  })

  it('returns a selectable id unchanged', () => {
    expect(resolveSelectableModelId('claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
  })

  it('returns undefined for unknown and disabled ids', () => {
    expect(resolveSelectableModelId('nonexistent-model')).toBeUndefined()
    // Retired upstream with no declared successor — nothing to forward to.
    expect(resolveSelectableModelId('grok-code-fast-1')).toBeUndefined()
  })

  it('resolves every catalog id to a selectable model or undefined', () => {
    for (const model of MODELS) {
      const resolved = resolveSelectableModelId(model.id)
      if (resolved === undefined) continue
      expect(MODEL_IDS.has(resolved), `${model.id} → ${resolved}`).toBe(true)
    }
  })

  it('disables retired kimi-k2.7-code while keeping it priceable, and drops native cn from kimi-k2.6', () => {
    const k27 = getModel('kimi-k2.7-code')
    expect(k27).toBeDefined()
    expect(k27!.disabled).toBe(true)
    expect(k27!.inputPricePerMTok).toBeGreaterThan(0)
    expect(MODEL_IDS.has('kimi-k2.7-code')).toBe(false)
    expect(resolveSelectableModelId('kimi-k2.7-code')).toBe('kimi-k3.2-flash')

    const k26 = getModel('kimi-k2.6')
    expect(k26).toBeDefined()
    expect(k26!.regions).toEqual(['us'])
  })
})

// ---------------------------------------------------------------------------
// Default region — every multi-region model leads with its cheapest host
// ---------------------------------------------------------------------------

describe('default processing region', () => {
  const multiRegion = MODELS.filter((m) => !m.disabled && (m.regions?.length ?? 0) > 1)

  // Rates are read through `modelRegionRates`, the SAME resolution metering
  // uses: a region's `regionPricing` override, else the base (native) rates,
  // with an override's omitted cache fields falling back to that region's input
  // price. So a region can never be "missing" cache pricing here — it inherits
  // a comparable number the way a real bill would.
  const ratesFor = (model: (typeof MODELS)[number], region: string) =>
    modelRegionRates(model, region)

  it('has models to check (the invariant is not vacuous)', () => {
    expect(multiRegion.length).toBeGreaterThan(0)
  })

  it('defaults every multi-region model offering US processing to us (privacy-first policy)', () => {
    // Owner policy (2026-12-17): every model that offers a US zero-data-retention
    // host defaults to 'us' so prompts and code never route to China by default.
    // Users can still opt into 'cn' explicitly via the model picker.
    const withUs = multiRegion.filter((m) => (m.regions as string[]).includes('us'))
    expect(withUs.length).toBeGreaterThan(0)
    for (const model of withUs) {
      expect(
        model.regions?.[0],
        `${model.id}: offers 'us' so its default region (regions[0]) must be 'us', got '${model.regions?.[0]}'`,
      ).toBe('us')
      expect(effectiveModelRegion(model), model.id).toBe('us')
    }
  })

  it('leads with the cheaper host on any multi-region model without a US option', () => {
    // Models without a US host fall back to the blended agentic workload check
    // (~94% cache hits) so regions[0] stays the cheapest available host.
    const withoutUs = multiRegion.filter((m) => !(m.regions as string[]).includes('us'))
    const MIX = { cacheRead: 47_000, input: 3_000, output: 800 } // ~94% cache hits
    const at = new Date(
      Math.max(
        Date.now(),
        ...MODELS.flatMap((m) =>
          m.scheduledPricing ? [Date.parse(m.scheduledPricing.effectiveFrom)] : [],
        ),
      ),
    )
    const blended = (model: (typeof MODELS)[number], region: string) => {
      const r = modelRegionRates(model, region, at)
      return (
        MIX.cacheRead * r.cacheReadPricePerMTok +
        MIX.input * r.inputPricePerMTok +
        MIX.output * r.outputPricePerMTok
      )
    }
    for (const model of withoutUs) {
      const regions = model.regions as string[]
      const def = blended(model, regions[0])
      for (const other of regions.slice(1)) {
        expect(
          def,
          `${model.id}: default region '${regions[0]}' costs ${def / 1e6} per turn on the ` +
            `agentic mix but '${other}' costs ${blended(model, other) / 1e6} — lead with the cheaper host`,
        ).toBeLessThanOrEqual(blended(model, other))
      }
    }
  })

  it('defaults deepseek-flash, deepseek-v4-pro, qwen4-35b-a3b and glm-5.3-flash to us while keeping cn selectable', () => {
    // Regression guard for the 2026-12-17 US-default flip: default dispatch uses
    // the US re-host rate card (flat, no CN peak surcharge), while explicit 'cn'
    // still resolves to native rates and (for DeepSeek) native 2x peak windows.
    const peakAt = new Date('2026-09-24T02:00:00Z') // Thu 02:00 UTC — CN peak, non-holiday
    for (const [id, expectedRegions, usRates, cnRates, hasCnPeak] of [
      [
        'deepseek-flash',
        ['us', 'cn'],
        {
          // DeepInfra's card since 2026-12-24 (was 0.2 / 0.6 / 0.006).
          inputPricePerMTok: 0.098,
          outputPricePerMTok: 0.294,
          cacheReadPricePerMTok: 0.00294,
          cacheWritePricePerMTok: 0.098,
        },
        {
          inputPricePerMTok: 0.15,
          outputPricePerMTok: 0.6,
          cacheReadPricePerMTok: 0.003,
          cacheWritePricePerMTok: 0.15,
        },
        true,
      ],
      [
        'deepseek-v4-pro',
        ['us', 'cn'],
        {
          inputPricePerMTok: 1.3,
          outputPricePerMTok: 2.6,
          cacheReadPricePerMTok: 0.1,
          cacheWritePricePerMTok: 1.3,
        },
        {
          inputPricePerMTok: 0.66,
          outputPricePerMTok: 1.98,
          cacheReadPricePerMTok: 0.022,
          cacheWritePricePerMTok: 0.66,
        },
        true,
      ],
      [
        'qwen4-35b-a3b',
        ['us', 'cn'],
        {
          inputPricePerMTok: 0.06,
          outputPricePerMTok: 0.36,
          cacheReadPricePerMTok: 0.003,
          cacheWritePricePerMTok: 0.06,
        },
        {
          inputPricePerMTok: 0.057,
          outputPricePerMTok: 0.339,
          cacheReadPricePerMTok: 0.003,
          cacheWritePricePerMTok: 0.071,
        },
        false,
      ],
      [
        'glm-5.3-flash',
        ['us', 'eu', 'cn'],
        {
          inputPricePerMTok: 0.15,
          outputPricePerMTok: 0.5,
          cacheReadPricePerMTok: 0.03,
          cacheWritePricePerMTok: 0.15,
        },
        {
          inputPricePerMTok: 0.15,
          outputPricePerMTok: 0.5,
          cacheReadPricePerMTok: 0.03,
          cacheWritePricePerMTok: 0.15,
        },
        false,
      ],
    ] as const) {
      const model = MODELS.find((m) => m.id === id)!
      expect(model.regions, id).toEqual(expectedRegions)
      expect(effectiveModelRegion(model), id).toBe('us')
      expect(modelRegionRates(model), id).toEqual(usRates)
      expect(modelRegionRates(model, 'cn'), id).toEqual(cnRates)
      expect(priceMultiplierAt(model, peakAt), `${id} default us`).toBe(1)
      expect(priceMultiplierAt(model, peakAt, 'cn'), `${id} explicit cn`).toBe(hasCnPeak ? 2 : 1)
    }
  })

  it('never leaves a region that beats the default on all axes when no US privacy override applies', () => {
    // For multi-region models without a US option, a non-default region must not
    // strictly beat the default on input and output while being no worse on cache.
    const withoutUs = multiRegion.filter((m) => !(m.regions as string[]).includes('us'))
    for (const model of withoutUs) {
      const regions = model.regions as string[]
      const def = ratesFor(model, regions[0])
      for (const other of regions.slice(1)) {
        const alt = ratesFor(model, other)
        const beatsOnBoth =
          alt.inputPricePerMTok < def.inputPricePerMTok &&
          alt.outputPricePerMTok < def.outputPricePerMTok
        const noWorseOnCache = alt.cacheReadPricePerMTok <= def.cacheReadPricePerMTok
        expect(
          beatsOnBoth && noWorseOnCache,
          `${model.id}: region '${other}' is cheaper than the default '${regions[0]}' on input, ` +
            'output AND cache reads — make it the default',
        ).toBe(false)
      }
    }
  })

  it('declares a region list on every model of a provider that has a re-host', () => {
    // `regions` is optional and defaults to ['us'] (effectiveModelRegion), so a
    // model of a re-hosted provider that omits it silently routes to the US
    // bond, which only knows the ids in its modelMap. Declaring the list keeps
    // that decision in the catalog where the freshness gate can check it.
    const rehosted = new Set(
      MODELS.filter((m) => m.regionPricing && !m.disabled).map((m) => m.provider),
    )
    for (const model of MODELS) {
      if (model.disabled || !rehosted.has(model.provider)) continue
      expect(model.regions, `${model.id} (${model.provider} has a region re-host)`).toBeDefined()
    }
  })

  it('keeps kimi-k3 on the US host it is priced for', () => {
    const k3 = MODELS.find((m) => m.id === 'kimi-k3')!
    expect(k3.regions).toEqual(['us', 'cn'])
    expect(k3.regionPricing?.us).toEqual({
      inputPricePerMTok: 2.85,
      outputPricePerMTok: 14.25,
      cacheReadPricePerMTok: 0.285,
    })
    // No cache-write override → the region's input rate, per modelRegionRates.
    expect(modelRegionRates(k3, 'us').cacheWritePricePerMTok).toBe(2.85)
    // CN keeps the native rates even though it is no longer regions[0]: rate
    // resolution is `regionPricing[region] ?? base`, never "base == regions[0]".
    expect(modelRegionRates(k3, 'cn')).toEqual({
      inputPricePerMTok: 3,
      outputPricePerMTok: 15,
      cacheReadPricePerMTok: 0.3,
      cacheWritePricePerMTok: 3,
    })
  })

  it('does not make any new model free-tier selectable', () => {
    // Region work must never widen the free tier: exactly one model is free.
    //
    // The per-region carve-out holder (when one exists) must be whichever model
    // molecule-dev sets as `FREE_TIER_MODELS.plan` — it exists solely to keep
    // THAT model usable on the free tier, and `freeTierAllows` checks the
    // pairing before it looks at regions. A mismatch does not widen anything
    // (the pairing check fails closed), it just leaves a model claiming a
    // free-tier relationship it does not have. Holders so far: deepseek-v4-pro
    // until 2026-08-14, minimax-m3 until 2026-08-18, gpt-5.6-luna until
    // 2026-09-10 — none since (the free pair is deepseek-flash for both modes,
    // which is outright `freeTier` and needs no carve-out).
    expect(MODELS.filter((m) => m.freeTier).map((m) => m.id)).toEqual(['deepseek-flash'])
    expect(MODELS.filter((m) => m.freeTierRegions)).toEqual([])
    // A carve-out, if one returns, must name a region its model actually offers
    // — otherwise the free tier's own default is unselectable.
    for (const m of MODELS) {
      for (const region of m.freeTierRegions ?? []) {
        expect(m.regions ?? ['us']).toContain(region)
      }
    }
    const k3 = MODELS.find((m) => m.id === 'kimi-k3')!
    expect(k3.freeTier).toBeUndefined()
    expect(k3.freeTierRegions).toBeUndefined()
  })
})

describe('long-context pricing (models priced by prompt length)', () => {
  const haiku = MODELS.find((m) => m.id === 'claude-haiku-5-5')!

  it('claude-haiku-5-5 declares the 5x band above 100K prompt tokens', () => {
    expect(haiku.longContextPricing).toEqual({
      aboveInputTokens: 100_000,
      inputPricePerMTok: 0.5,
      outputPricePerMTok: 2.5,
      cacheReadPricePerMTok: 0.05,
      cacheWritePricePerMTok: 0.625,
    })
  })

  it('a prompt at the threshold bills the base rates; one token over bills the long band', () => {
    expect(modelRegionRates(haiku, undefined, undefined, 100_000).inputPricePerMTok).toBe(0.1)
    const over = modelRegionRates(haiku, undefined, undefined, 100_001)
    expect(over).toEqual({
      inputPricePerMTok: 0.5,
      outputPricePerMTok: 2.5,
      cacheReadPricePerMTok: 0.05,
      cacheWritePricePerMTok: 0.625,
    })
  })

  it('without a prompt size the base rates apply, and models without a band never change', () => {
    expect(modelRegionRates(haiku).inputPricePerMTok).toBe(0.1)
    const plain = MODELS.find((m) => !m.longContextPricing)!
    expect(modelRegionRates(plain, undefined, undefined, 5_000_000)).toEqual(
      modelRegionRates(plain),
    )
  })

  it('every declared band is complete and strictly dearer than the base rates', () => {
    for (const m of MODELS.filter((x) => x.longContextPricing)) {
      const band = m.longContextPricing!
      expect(band.aboveInputTokens, m.id).toBeGreaterThan(0)
      expect(band.inputPricePerMTok, m.id).toBeGreaterThan(m.inputPricePerMTok)
      expect(band.outputPricePerMTok, m.id).toBeGreaterThan(m.outputPricePerMTok)
      expect(band.cacheReadPricePerMTok, m.id).toBeGreaterThan(0)
      expect(band.cacheWritePricePerMTok, m.id).toBeGreaterThan(0)
      // The band's own cache conventions mirror the base ones: a cache hit is
      // never dearer than the band's fresh input, a write never cheaper.
      expect(band.cacheReadPricePerMTok, m.id).toBeLessThanOrEqual(band.inputPricePerMTok)
      expect(band.cacheWritePricePerMTok, m.id).toBeGreaterThanOrEqual(band.inputPricePerMTok)
    }
  })

  it('a scheduled change can never land an inverted band — what bills after the instant stays dearer than the landing base rates', () => {
    // The gate that makes a banded model's price change stageable: comparing
    // only the static fields (the test above) would let a base-only schedule
    // leave a band that is CHEAPER than the landed base — the long prompts
    // silently under-meter while the freshness gate sees only base rates.
    // Staging a base change on a banded model must declare a band that holds
    // against the SCHEDULED base, or the static band must already hold.
    for (const m of MODELS.filter((x) => x.scheduledPricing)) {
      const s = m.scheduledPricing!
      const band = s.longContextPricing ?? m.longContextPricing
      if (!band) continue
      expect(band.aboveInputTokens, `${m.id} post-instant band threshold`).toBeGreaterThan(0)
      expect(
        band.inputPricePerMTok,
        `${m.id}: the band billing after ${s.effectiveFrom} is not dearer than the scheduled base input`,
      ).toBeGreaterThan(s.inputPricePerMTok)
      expect(
        band.outputPricePerMTok,
        `${m.id}: the band billing after ${s.effectiveFrom} is not dearer than the scheduled base output`,
      ).toBeGreaterThan(s.outputPricePerMTok)
      expect(band.cacheReadPricePerMTok, m.id).toBeGreaterThan(0)
      expect(band.cacheWritePricePerMTok, m.id).toBeGreaterThan(0)
    }
  })
})

describe('Mistral EU regional models', () => {
  it('registers mistral-large-4, mistral-5-flash, and mistral-5-nano pinned to eu with 1.1x EU pricing', () => {
    const mistral = getModelsByProvider('mistral').filter(isSelectableModel)
    expect(mistral.map((m) => m.id)).toEqual([
      'mistral-large-4',
      'mistral-5-flash',
      'mistral-5-nano',
    ])
    for (const m of mistral) {
      expect(m.regions, m.id).toEqual(['eu'])
      expect(effectiveModelRegion(m), m.id).toBe('eu')
      expect(effectiveModelRegion(m, 'us'), m.id).toBe('eu')
      expect(m.webSearchToolType, m.id).toBeUndefined()
      const euRates = modelRegionRates(m, 'eu')
      expect(euRates.inputPricePerMTok, m.id).toBeCloseTo(m.inputPricePerMTok * 1.1, 6)
      expect(euRates.outputPricePerMTok, m.id).toBeCloseTo(m.outputPricePerMTok * 1.1, 6)
      expect(euRates.cacheReadPricePerMTok, m.id).toBeCloseTo(m.cacheReadPricePerMTok * 1.1, 6)
      expect(euRates.cacheWritePricePerMTok, m.id).toBeCloseTo(m.cacheWritePricePerMTok * 1.1, 6)
    }
  })

  it('pins rejectsTemperature on mistral-5-flash and mistral-5-nano and matches each model effort ladder', () => {
    const large4 = getModel('mistral-large-4')!
    const flash5 = getModel('mistral-5-flash')!
    const nano5 = getModel('mistral-5-nano')!

    expect(large4.supportedEffortLevels).toEqual(['low', 'medium', 'high'])
    expect(large4.defaultEffortLevel).toBe('high')
    expect(large4.rejectsTemperature).toBeUndefined()

    for (const m of [flash5, nano5]) {
      expect(m.supportedEffortLevels, m.id).toEqual(['low', 'high', 'max'])
      expect(m.defaultEffortLevel, m.id).toBe('high')
      expect(m.rejectsTemperature, m.id).toBe(true)
    }
  })

  it('offers Mistral EU regional hosting on glm-5.4 (EU default) and glm-5.3-flash (US default, EU + CN selectable)', () => {
    const glm54 = getModel('glm-5.4')!
    expect(glm54.regions).toEqual(['eu', 'cn'])
    expect(effectiveModelRegion(glm54)).toBe('eu')
    expect(effectiveModelRegion(glm54, 'cn')).toBe('cn')
    expect(modelRegionRates(glm54)).toEqual({
      inputPricePerMTok: 1.54,
      outputPricePerMTok: 4.84,
      cacheReadPricePerMTok: 0.198,
      cacheWritePricePerMTok: 1.54,
    })
    expect(modelRegionRates(glm54, 'cn')).toEqual({
      inputPricePerMTok: 1.4,
      outputPricePerMTok: 4.4,
      cacheReadPricePerMTok: 0.26,
      cacheWritePricePerMTok: 1.4,
    })

    const glm53Flash = getModel('glm-5.3-flash')!
    expect(glm53Flash.regions).toEqual(['us', 'eu', 'cn'])
    expect(effectiveModelRegion(glm53Flash)).toBe('us')
    expect(effectiveModelRegion(glm53Flash, 'eu')).toBe('eu')
    expect(modelRegionRates(glm53Flash, 'eu')).toEqual({
      inputPricePerMTok: 0.165,
      outputPricePerMTok: 0.55,
      cacheReadPricePerMTok: 0.033,
      cacheWritePricePerMTok: 0.165,
    })
  })
})

describe('free-tier cost eligibility (cheaper models than free-tier default)', () => {
  it('allows the free-tier default and every selectable model strictly cheaper than it', () => {
    const base = getFreeTierDefaultModel()
    expect(base?.id).toBe('deepseek-flash')
    const ceiling = modelBlendedCost(base!, effectiveModelRegion(base!))

    expect(isFreeTierEligible(base!, 'us')).toBe(true)
    expect(isFreeTierEligible(base!, 'cn')).toBe(true)

    for (const id of ['qwen4-35b-a3b']) {
      const m = getModel(id)!
      expect(m, id).toBeDefined()
      expect(modelBlendedCost(m), id).toBeLessThan(ceiling)
      expect(isFreeTierEligible(m), id).toBe(true)
    }

    // 2026-12-24: DeepInfra cut the free default's US card to 49%
    // ($0.20/$0.60/$0.006 → $0.098/$0.294/$0.00294), which halved the
    // ceiling, so gpt-6-luna, claude-haiku-5-5, mistral-5-nano, qwen3.8-flash
    // and deepseek-v4-flash are no longer strictly cheaper than it. They stay
    // listed on the paid side so a future reprice moves them deliberately.
    for (const id of [
      'gpt-6-luna',
      'claude-haiku-5-5',
      'mistral-5-nano',
      'qwen3.8-flash',
      'deepseek-v4-flash',
      'minimax-m3.1-flash',
      'glm-5.3-flash',
      'gpt-6.2-sol',
      'claude-opus-5-5',
    ]) {
      const m = getModel(id)!
      expect(m, id).toBeDefined()
      expect(modelBlendedCost(m), id).toBeGreaterThan(ceiling)
      expect(isFreeTierEligible(m), id).toBe(false)
      expect(freeTierEligibleRegions(m), id).toEqual([])
    }
  })

  it('evaluates per-region cost independently and excludes disabled/superseded/equal-cost models', () => {
    const base = getFreeTierDefaultModel()!
    const cheapInCnOnly = {
      ...base,
      id: 'synthetic-regional',
      freeTier: undefined,
      regions: ['us', 'cn'],
      inputPricePerMTok: 0.05,
      outputPricePerMTok: 0.2,
      cacheReadPricePerMTok: 0.002,
      cacheWritePricePerMTok: 0.05,
      regionPricing: {
        us: { inputPricePerMTok: 1.0, outputPricePerMTok: 4.0, cacheReadPricePerMTok: 0.1 },
      },
    }
    expect(isFreeTierEligible(cheapInCnOnly, 'us')).toBe(false)
    expect(isFreeTierEligible(cheapInCnOnly, 'cn')).toBe(true)
    expect(freeTierEligibleRegions(cheapInCnOnly)).toEqual(['cn'])

    // Equal-cost non-freeTier model stays paid-only (strictly cheaper only).
    const sameCost = { ...base, id: 'synthetic-same-cost', freeTier: undefined }
    expect(isFreeTierEligible(sameCost, effectiveModelRegion(base))).toBe(false)

    // Disabled / superseded cheap models are never eligible.
    const cheapDisabled = { ...getModel('qwen4-35b-a3b')!, disabled: true }
    const cheapSuperseded = { ...getModel('qwen4-35b-a3b')!, supersededBy: 'qwen4-max' }
    expect(isFreeTierEligible(cheapDisabled)).toBe(false)
    expect(isFreeTierEligible(cheapSuperseded)).toBe(false)
    expect(freeTierEligibleRegions(cheapDisabled)).toEqual([])
  })
})
