import { format } from 'prettier'
/** Bundle the original AI model catalog and verify that the Java data stays current. */

import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'

const upstream = new URL('../../packages/api/resources/ai-models/src/', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(upstream.href) &&
      specifier.startsWith('./') &&
      specifier.endsWith('.js')
    ) {
      return next(specifier.replace(/\.js$/, '.ts'), context)
    }
    return next(specifier, context)
  },
})
const { modelRegionRates, priceMultiplierAt, resolveSelectableModelId, withEffectivePricing } =
  await import(new URL('lookup.ts', upstream))
hooks.deregister()

const model = {
  ...MODELS[0],
  id: 'rust-pricing-fixture',
  regions: ['cn', 'us'],
  inputPricePerMTok: 1,
  outputPricePerMTok: 2,
  cacheReadPricePerMTok: 0.1,
  cacheWritePricePerMTok: 1.5,
  regionPricing: { us: { inputPricePerMTok: 3, outputPricePerMTok: 4 } },
  longContextPricing: {
    aboveInputTokens: 1100,
    inputPricePerMTok: 2,
    outputPricePerMTok: 4,
    cacheReadPricePerMTok: 0.2,
    cacheWritePricePerMTok: 3,
  },
  peakPricing: {
    windows: [{ startMinuteUtc: 1380, endMinuteUtc: 120, daysOfWeekUtc: [5] }],
    multiplier: 2,
    excludedDatesUtc: ['2026-03-20'],
  },
  scheduledPricing: {
    effectiveFrom: '2026-04-01T10:00:00Z',
    inputPricePerMTok: 0.5,
    outputPricePerMTok: 1,
    cacheReadPricePerMTok: 0.05,
    cacheWritePricePerMTok: 0.75,
    peakPricing: { windows: [], multiplier: 1 },
    longContextPricing: {
      aboveInputTokens: 1300,
      inputPricePerMTok: 1,
      outputPricePerMTok: 2,
      cacheReadPricePerMTok: 0.1,
      cacheWritePricePerMTok: 1.5,
    },
  },
}
const pricing = [
  ['2026-03-21T00:30:00Z', 'cn', 1101],
  ['2026-03-27T23:00:00Z', 'cn', 1100],
  ['2026-03-28T01:59:59Z', 'cn', 1101],
  ['2026-03-28T02:00:00Z', 'cn', 1101],
  ['2026-03-28T01:59:59Z', 'us', 9999],
  ['2026-04-01T09:59:59Z', 'invalid', 1400],
  ['2026-04-01T10:00:00Z', 'cn', 1200],
  ['2026-04-01T10:00:00Z', 'cn', 1400],
  ['2026-04-01T10:00:00Z', 'us', 1400],
].map(([time, region, promptTokens]) => {
  const at = new Date(time)
  return {
    time,
    region,
    promptTokens,
    rates: modelRegionRates(model, region, at, promptTokens),
    multiplier: priceMultiplierAt(model, at, region),
    projection: withEffectivePricing(model, at),
  }
})
const successors = MODELS.map(({ id }) => ({
  id,
  replacement: resolveSelectableModelId(id) ?? null,
}))

const translationBonds = new URL('../../packages/api/bonds/ai-translation/', import.meta.url)
async function translationCodes(name) {
  const source = await readFile(new URL(name + '/src/provider.ts', translationBonds), 'utf8')
  const block = source.match(/const LANGUAGE_CODES = \[([^\]]+)\]/)?.[1]
  if (!block) throw new Error('No translation language list in ' + name)
  return Array.from(block.matchAll(/'([a-zA-Z-]+)'/g), ([, code]) => code)
}
const hostedCodes = await translationCodes('molecule')
const llmCodes = await translationCodes('llm')
if (JSON.stringify(hostedCodes) !== JSON.stringify(llmCodes)) {
  throw new Error('The hosted and LLM translation language lists differ.')
}
const display = new Intl.DisplayNames(['en'], { type: 'language' })
const translationLanguages = hostedCodes.map((language) => ({
  language,
  name: display.of(language) ?? language,
}))

for (const [file, data] of [
  ['ai-models.json', MODELS],
  ['ai-pricing-contract.json', { model, pricing, successors }],
  ['model_translation_languages.json', translationLanguages],
]) {
  const target = new URL('../core/src/main/resources/dev/molecule/' + file, import.meta.url)
  const content = await format(JSON.stringify(data, null, 2) + '\n', {
    parser: 'json',
    printWidth: 100,
  })
  if (process.argv.includes('--check')) {
    if ((await readFile(target, 'utf8')) !== content)
      throw new Error(`Stale Java ${file}. Run node java/scripts/sync-ai-models.mjs.`)
  } else {
    await writeFile(target, content, 'utf8')
  }
}
console.log(`Checked ${MODELS.length} AI model definitions.`)
