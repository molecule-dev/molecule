import { readFile } from 'node:fs/promises'
import {
  MODELS,
  getModelsByProvider,
  getAvailableModels,
  effectiveBaseRates,
  effectivePeakPricing,
  effectiveLongContextPricing,
  MODEL_IDS,
  resolveSelectableModelId,
  withEffectivePricing,
  priceMultiplierAt,
  modelRegionRates,
} from '@molecule/api-resource-ai-models'
const { model, pricing } = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/ai-pricing-contract.json', import.meta.url)),
)
const successors = MODELS.map(({ id }) => ({
  id,
  replacement: resolveSelectableModelId(id) ?? null,
}))
const prices = pricing.map(({ time, region, promptTokens }) => {
  const at = new Date(time)
  return {
    time,
    region,
    promptTokens,
    rates: modelRegionRates(model, region, at, promptTokens),
    projection: withEffectivePricing(model, at),
    multiplier: priceMultiplierAt(model, at, region),
  }
})
const providers = [...new Set(MODELS.map((m) => m.provider)), 'unknown'].map((id) => ({
  id,
  all: getModelsByProvider(id),
  selectable: getAvailableModels([id]),
}))
const tiers = pricing.map(({ time }) => {
  const at = new Date(time)
  return {
    time,
    base: effectiveBaseRates(model, at),
    peak: effectivePeakPricing(model, at),
    long: effectiveLongContextPricing(model, at),
  }
})
console.log(
  JSON.stringify({ providers, tiers, models: MODELS, ids: [...MODEL_IDS], successors, prices }),
)
