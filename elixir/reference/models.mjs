import { readFile } from 'node:fs/promises'
import {
  MODELS,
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
console.log(JSON.stringify({ models: MODELS, ids: [...MODEL_IDS], successors, prices }))
