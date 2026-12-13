import { bond, reset } from '@molecule/api-bond'
import {
  MODELS,
  MODEL_IDS,
  effectiveBaseRates,
  effectiveLongContextPricing,
  effectiveModelRegion,
  effectivePeakPricing,
  getAvailableModels,
  getModel,
  getModelsByProvider,
  isSelectableModel,
  list,
  modelRegionRates,
  priceMultiplierAt,
  resolveSelectableModelId,
  routes,
  withEffectivePricing,
} from '@molecule/api-resource-ai-models'

const sampleInstant = new Date('2026-07-04T01:30:00.000Z')
const scheduledModel = {
  id: 'synthetic-scheduled',
  provider: 'openai',
  label: 'Synthetic',
  description: 'Test',
  contextWindow: 128000,
  maxOutputTokens: 16000,
  inputPricePerMTok: 1,
  outputPricePerMTok: 2,
  cacheReadPricePerMTok: 0.1,
  cacheWritePricePerMTok: 1.25,
  regions: ['cn', 'us'],
  regionPricing: {
    us: { inputPricePerMTok: 3, outputPricePerMTok: 6 },
  },
  peakPricing: {
    multiplier: 2,
    windows: [{ startMinuteUtc: 23 * 60, endMinuteUtc: 2 * 60, daysOfWeekUtc: [5] }],
    excludedDatesUtc: ['2026-07-10'],
  },
  longContextPricing: {
    aboveInputTokens: 200000,
    inputPricePerMTok: 4,
    outputPricePerMTok: 8,
    cacheReadPricePerMTok: 0.4,
    cacheWritePricePerMTok: 5,
  },
  scheduledPricing: {
    effectiveFrom: '2026-07-01T00:00:00.000Z',
    inputPricePerMTok: 1.5,
    outputPricePerMTok: 3,
    cacheReadPricePerMTok: 0.15,
    cacheWritePricePerMTok: 1.8,
    peakPricing: {
      multiplier: 1.5,
      windows: [{ startMinuteUtc: 23 * 60, endMinuteUtc: 2 * 60, daysOfWeekUtc: [5] }],
      excludedDatesUtc: ['2026-07-10'],
    },
    longContextPricing: {
      aboveInputTokens: 100000,
      inputPricePerMTok: 5,
      outputPricePerMTok: 10,
      cacheReadPricePerMTok: 0.5,
      cacheWritePricePerMTok: 6,
    },
  },
}

const beforeInstant = new Date('2026-06-20T01:30:00.000Z')
const excludedInstant = new Date('2026-07-11T00:30:00.000Z')

async function callList(userId, providers) {
  reset()
  for (const name of providers) bond('ai', name, { name })
  let status = 200
  let body = null
  const res = {
    locals: userId ? { session: { userId } } : {},
    status(s) {
      status = s
      return res
    },
    json(payload) {
      body = payload
      return res
    },
  }
  await list({}, res)
  return { status, body }
}

const allProviders = [...new Set(MODELS.map((m) => m.provider))].sort()
const resolved = Object.fromEntries(
  MODELS.map((m) => [m.id, resolveSelectableModelId(m.id) ?? null]),
)
const byProvider = Object.fromEntries(
  allProviders.map((p) => [p, getModelsByProvider(p).map((m) => m.id)]),
)

console.log(
  JSON.stringify({
    routes,
    count: MODELS.length,
    selectableIds: [...MODEL_IDS],
    resolved,
    byProvider,
    availableOpenAiAnthropic: getAvailableModels(['openai', 'anthropic']).map((m) => m.id),
    unknownModel: getModel('does-not-exist') ?? null,
    synthetic: {
      regions: [
        effectiveModelRegion(scheduledModel),
        effectiveModelRegion(scheduledModel, 'us'),
        effectiveModelRegion(scheduledModel, 'eu'),
        effectiveModelRegion(undefined, 'eu'),
        effectiveModelRegion({ regions: [] }, 'eu'),
      ],
      beforeBase: effectiveBaseRates(scheduledModel, beforeInstant),
      afterBase: effectiveBaseRates(scheduledModel, sampleInstant),
      beforePeak: effectivePeakPricing(scheduledModel, beforeInstant) ?? null,
      afterPeak: effectivePeakPricing(scheduledModel, sampleInstant) ?? null,
      beforeLong: effectiveLongContextPricing(scheduledModel, beforeInstant) ?? null,
      afterLong: effectiveLongContextPricing(scheduledModel, sampleInstant) ?? null,
      beforeProjected: withEffectivePricing(scheduledModel, beforeInstant),
      afterProjected: withEffectivePricing(scheduledModel, sampleInstant),
      multipliers: [
        priceMultiplierAt(undefined, sampleInstant),
        priceMultiplierAt(scheduledModel, beforeInstant, 'cn'),
        priceMultiplierAt(scheduledModel, sampleInstant, 'cn'),
        priceMultiplierAt(scheduledModel, sampleInstant, 'us'),
        priceMultiplierAt(scheduledModel, excludedInstant, 'cn'),
      ],
      regionRates: [
        modelRegionRates(scheduledModel, 'cn', beforeInstant, 150000),
        modelRegionRates(scheduledModel, 'cn', beforeInstant, 250000),
        modelRegionRates(scheduledModel, 'cn', sampleInstant, 150000),
        modelRegionRates(scheduledModel, 'us', sampleInstant, 250000),
      ],
    },
    handlers: {
      unauth: await callList(null, ['openai']),
      emptyBonds: await callList('u1', []),
      openaiOnly: await callList('u1', ['openai']),
    },
  }),
)
