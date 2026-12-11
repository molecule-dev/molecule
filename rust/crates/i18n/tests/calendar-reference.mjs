import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createSimpleI18nProvider: fallback, interpolate } = await import(
  pathToFileURL(process.env.MOLECULE_TEST_I18N_CORE_JS_MODULE)
)
const { createSimpleI18nProvider: simple } = await import(
  pathToFileURL(process.env.MOLECULE_TEST_I18N_SIMPLE_JS_MODULE)
)

const epoch = Date.parse('2026-04-25T10:37:42Z')
Date.now = () => epoch
assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC')

const cases = []
const dateStyles = [undefined, 'short', 'medium', 'long', 'full']
const timeStyles = [undefined, 'short', 'medium', 'long', 'full']
const locales = ['en-US', 'en-GB', 'fr-FR', 'de-DE', 'es-ES', 'ja-JP', 'ar-EG']
const calendarDates = [
  epoch,
  Date.parse('2026-04-05T01:02:03Z'),
  Date.parse('2026-12-17T21:02:03Z'),
]
const processLocale = Intl.DateTimeFormat().resolvedOptions().locale
const template = 'On {{ date }}, {{enabled}} had {{count}} updates. {{ missing }}'
for (const timestamp of calendarDates) {
  const expected = interpolate(template, { date: new Date(timestamp), enabled: true, count: 2 })
  cases.push({ kind: 'interpolation', locale: processLocale, timestamp, template, expected })
}
for (const locale of locales) {
  const core = fallback(locale)
  const bonded = simple(locale)
  for (const timestamp of calendarDates) {
    for (const dateStyle of dateStyles) {
      for (const timeStyle of timeStyles) {
        const options = { dateStyle, timeStyle }
        const expected = bonded.formatDate(timestamp, options)
        assert.equal(core.formatDate(timestamp, options), expected)
        cases.push({ kind: 'date', locale, epoch: timestamp, ...options, expected })
      }
    }
  }
  for (const type of ['conjunction', 'disjunction', 'unit']) {
    for (const values of [[], ['Madrid'], ['Madrid', 'Roma'], ['Madrid', 'Roma', 'Oslo']]) {
      const expected = bonded.formatList(values, { type })
      assert.equal(core.formatList(values, { type }), expected)
      cases.push({ kind: 'list', locale, type, values, expected })
    }
  }
  for (const [delta, unit] of [
    [0],
    [59_499],
    [59_500],
    [60_000],
    [-3_599_500],
    [-86_400_000],
    [2_591_999_500],
    [31_536_000_000],
    [-129_600_000, 'day'],
    [1_209_600_000, 'week'],
    [7_776_000_000, 'quarter'],
    [24_000, 'minute'],
  ]) {
    for (const [provider, isFallback] of [
      [core, true],
      [bonded, false],
    ]) {
      const timestamp = epoch + delta
      const expected = provider.formatRelativeTime(timestamp, { unit })
      cases.push({ kind: 'relative', locale, epoch, timestamp, unit, isFallback, expected })
    }
  }
}
process.stdout.write(JSON.stringify(cases))
