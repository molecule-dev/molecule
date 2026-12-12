import * as core from '@molecule/api-i18n'
import * as simple from '@molecule/api-i18n-simple'
const now = Date.parse('2026-03-10T12:00:00Z')
Date.now = () => now
const numbers = [
  {},
  { style: 'percent' },
  { style: 'currency', currency: 'EUR' },
  { useGrouping: false, maximumFractionDigits: 2, minimumFractionDigits: 2 },
]
const dates = [{}, { dateStyle: 'long' }, { dateStyle: 'full' }, { dateStyle: 'medium' }]
const lists = ['conjunction', 'disjunction', 'unit']
const diffs = [
  [0],
  [60000],
  [59999],
  [-86400000],
  [8 * 86400000, 'weeks'],
  [3600000],
  [24000],
  [8000000000, 'quarter'],
  [-32000000000],
]
const counts = [0, 1, 2, 3, 5, 11, 101, 1.5]
const phrases = {
  fallback: 'Hello {{name}}',
  nested: { value: 'inside' },
  'nested.value': 'literal',
  item_one: 'one {{count}}',
  item_other: 'many {{count}}',
  item_few: 'few {{count}}',
}
const longList = ['🪐'.repeat(90), 'coffee', 'résumé']
const data = {
  longList,
  formatted: core.createSimpleI18nProvider().formatList(longList),
  now,
  numbers,
  dates,
  lists,
  diffs,
  counts,
  phrases,
}
for (const [id, mod] of Object.entries({ core, simple })) {
  const p = mod.createSimpleI18nProvider()
  p.addTranslations('en', phrases)
  p.addLocale({ code: 'ar', name: 'Arabic', direction: 'rtl' })
  p.addTranslations('ar', { hello: 'يا {{name}}' }, 'greetings')
  p.addTranslations('ar', { bye: 'Bye' }, 'greetings')
  data[id] = { locales: p.getLocales(), tests: [] }
  for (const code of ['en', 'de', 'fr', 'es', 'ar', 'ja', 'pl', 'ru']) {
    if (!['en', 'ar'].includes(code)) p.addLocale({ code, name: code })
    p.setLocale(code)
    const fields = [
      p.getDirection(),
      p.exists('fallback'),
      p.t('fallback', { name: 'Sam' }),
      p.t('greetings.hello', { name: 'Amal' }),
      p.t('nested.value'),
      p.t('missing', undefined, { defaultValue: '{{count}}!', count: 2 }),
    ]
    const test = {
      code,
      fields,
      plurals: counts.map((count) => [
        core.getPluralForm(count, code),
        p.t('item', undefined, { count }),
      ]),
      numbers: numbers.map((opts) => p.formatNumber(1234.125, opts)),
      dates: dates.map((opts) => p.formatDate(now, opts)),
      lists: lists.map((type) => p.formatList(['a', 'b', 'c'], { type })),
      times: diffs.map(([diff, unit]) => p.formatRelativeTime(now + diff, { unit })),
    }
    data[id].tests.push(test)
  }
}
console.log(JSON.stringify(data))
