import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const { createSimpleI18nProvider: fallback } = await import(
  pathToFileURL(process.env.MOLECULE_TEST_I18N_CORE_JS_MODULE)
)
const { createSimpleI18nProvider: simple } = await import(
  pathToFileURL(process.env.MOLECULE_TEST_I18N_SIMPLE_JS_MODULE)
)
const known = JSON.parse(
  await readFile(new URL('../src/number_symbols.json', import.meta.url), 'utf8'),
)
const locales = new Set([...Object.keys(known), 'ar-EG', 'ar-SA', 'en-IN', 'es-MX', 'zh-Hant-TW'])
const styles = [
  ['decimal', { style: 'decimal' }],
  ['percent', { style: 'percent' }],
  ...['USD', 'JPY', 'EUR', 'KWD', 'XXX', 'ZZZ'].map((currency) => [
    `currency:${currency}`,
    { style: 'currency', currency },
  ]),
  ...[
    ...Intl.supportedValuesOf('unit'),
    'kilometer-per-hour',
    'liter-per-kilometer',
    'meter-per-second',
    'mile-per-hour',
  ].map((unit) => [`unit:${unit}`, { style: 'unit', unit }]),
]
const values = { nan: NaN, positive: Infinity, negative: -Infinity }
const cases = []
for (const locale of locales) {
  const core = fallback(locale)
  const bonded = simple(locale)
  for (const [style, spec] of styles) {
    const options = {
      ...spec,
      minimumFractionDigits: 2,
      maximumFractionDigits: 5,
      useGrouping: false,
    }
    for (const [kind, value] of Object.entries(values)) {
      const expected = bonded.formatNumber(value, options)
      assert.equal(core.formatNumber(value, options), expected)
      cases.push({ locale, style, kind, expected })
    }
  }
}
process.stdout.write(JSON.stringify(cases))
