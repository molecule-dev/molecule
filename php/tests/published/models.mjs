import { readFile } from 'node:fs/promises'

import { bond, unbondAll } from '@molecule/api-bond'
import * as catalog from '@molecule/api-resource-ai-models'

const fixture = JSON.parse(
  await readFile(new URL('../../data/ai-pricing-contract.json', import.meta.url), 'utf8'),
)
const providers = [...new Set(catalog.MODELS.map((model) => model.provider))]
const listings = []
for (const [session, active] of [
  [null, providers],
  [{ userId: 'authenticated' }, []],
  [{ userId: 'authenticated' }, ['openai']],
  [{ userId: 'authenticated' }, providers],
]) {
  unbondAll('ai')
  for (const name of active) bond('ai', name, {})
  let status = 200
  let body
  await catalog.list(
    {},
    {
      locals: { session },
      status(code) {
        status = code
        return this
      },
      json(value) {
        body = value
      },
    },
  )
  listings.push({ session, active, status, body })
}

const pricing = fixture.pricing.map(({ time, region, promptTokens }) => {
  const at = new Date(time)
  const model = fixture.model
  return {
    time,
    region,
    promptTokens,
    rates: catalog.modelRegionRates(model, region, at, promptTokens),
    multiplier: catalog.priceMultiplierAt(model, at, region),
    projection: catalog.withEffectivePricing(model, at),
  }
})
const rates = catalog.MODELS.flatMap((model) =>
  [...(model.regions ?? ['us']), 'invalid'].flatMap((region) =>
    [0, 1000000].map((tokens) => {
      const at = new Date('2026-03-19T12:00:00Z')
      return {
        id: model.id,
        region,
        tokens,
        at,
        rates: catalog.modelRegionRates(model, region, at, tokens),
        multiplier: catalog.priceMultiplierAt(model, at, region),
      }
    }),
  ),
)

process.stdout.write(
  JSON.stringify({
    models: catalog.MODELS,
    byProvider: Object.fromEntries(providers.map((p) => [p, catalog.getModelsByProvider(p)])),
    available: catalog.getAvailableModels(providers),
    successors: [...catalog.MODELS.map((m) => m.id), 'unknown'].map((id) => [
      id,
      catalog.resolveSelectableModelId(id) ?? null,
    ]),
    listings,
    pricing,
    fixtureModel: fixture.model,
    rates,
  }),
)
