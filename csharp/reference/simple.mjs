import { text as readStdin } from 'node:stream/consumers'
import { createSimpleI18nProvider } from '@molecule/api-i18n-simple'
import { getPluralForm } from '@molecule/api-i18n'
const locales = JSON.parse(await readStdin(process.stdin))
const counts = [
  -1.0004, -2, 0, 0.001, 0.1, 0.5, 1, 1.0005, 1.1, 1.2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
  15, 19, 20, 21, 22, 23, 24, 25, 30, 31, 41, 71, 81, 91, 99, 100, 101, 102, 103, 110, 111, 200,
  1000, 1000000,
]
const p = createSimpleI18nProvider()
const forms = Object.fromEntries(
  ['zero', 'one', 'two', 'few', 'many', 'other'].map((form) => [
    'item_' + form,
    form + ' {{count}}',
  ]),
)
p.addTranslations('en', { ...forms, greeting: 'Hi {{name}}' })
const checks = []
for (const locale of locales) {
  p.addLocale({ code: locale, name: locale, direction: locale === 'ar' ? 'rtl' : 'ltr' })
  p.addTranslations(locale, { ...forms, greeting: 'Hi {{name}}' })
  p.addTranslations(locale, { nested: { a: 'A' } }, 'group')
  p.addTranslations(locale, { nested: { b: 'B' } }, 'group')
  p.setLocale(locale)
  checks.push({
    locale,
    direction: p.getDirection(),
    plural: counts.map((n) => getPluralForm(n, locale)),
    texts: counts.map((count) => p.t('item', undefined, { count })),
    keys: ['group.nested.a', 'group.nested.b', 'greeting', 'missing'].map((k) => [
      k,
      p.exists(k),
      p.t(k, { name: 'M' }, { defaultValue: 'default {{name}}' }),
    ]),
  })
}
p.addTranslations('en', { fallback: 'Only English' })
p.setLocale('de')

// Preloaded initialLocales, addLocale with translations, plural fallbacks, defaultValue '', setLocale throw, formatting
const init = createSimpleI18nProvider('fr', [
  {
    code: 'fr',
    name: 'French',
    translations: {
      hi: 'Bonjour {{name}}',
      both: 'base',
      both_one: 'un {{count}}',
      both_other: 'plusieurs {{count}}',
      onlyOther_other: 'autre {{count}}',
    },
  },
])
const initLocalesBefore = JSON.parse(JSON.stringify(init.getLocales()))
init.addLocale({ code: 'de', name: 'German', translations: { hi: 'Hallo {{name}}' } })
init.addTranslations('en', {
  enPlural_one: 'one en {{count}}',
  enPlural_other: 'many en {{count}}',
})
init.addTranslations('fr', { clean: 'ok' })
let badLocaleError = null
try {
  init.setLocale('xx-UNKNOWN')
} catch (e) {
  badLocaleError = e.message
}
const sampleDate = new Date('2026-04-25T10:37:42.000Z')
const nowMs = Date.now()
const extras = {
  initLocale: init.getLocale(),
  initLocalesBefore,
  initLocalesAfter: init.getLocales(),
  frHi: init.t('hi', { name: 'Ada' }),
  deHi: init.t('hi', { name: 'Ada' }, { locale: 'de' }),
  pluralWinsOverBase: [
    init.t('both', undefined, { count: 1 }),
    init.t('both', undefined, { count: 3 }),
  ],
  pluralOtherFallback: init.t('onlyOther', undefined, { count: 1 }),
  pluralEnglishFallback: [
    init.t('enPlural', undefined, { count: 1 }),
    init.t('enPlural', undefined, { count: 4 }),
  ],
  pluralDefaultInterpolation: init.t(
    'absent',
    { name: 'Ada' },
    { count: 5, defaultValue: '{{name}} has {{count}}' },
  ),
  pluralOverrideCount: init.t('both', { count: 99 }, { count: 1 }),
  emptyDefault: init.t('absent', undefined, { defaultValue: '' }),
  richValues: init.t(
    'absent',
    { n: 7, b: false, d: sampleDate },
    { defaultValue: '{{n}}-{{b}}-{{d}}' },
  ),
  cleanAdded: init.t('clean'),
  badLocaleError,
  formats: ['en', 'fr', 'de', 'ar', 'ja'].map((loc) => {
    init.addLocale({ code: loc, name: loc })
    init.setLocale(loc)
    return {
      locale: loc,
      num: init.formatNumber(1234.56),
      cur: init.formatNumber(99.5, { style: 'currency', currency: 'USD' }),
      pct: init.formatNumber(0.5, { style: 'percent' }),
      nan: init.formatNumber(Number.NaN),
      date: init.formatDate(sampleDate, { dateStyle: 'medium' }),
      dateTime: init.formatDate(sampleDate, { dateStyle: 'short', timeStyle: 'short' }),
      dateRel: init.formatDate(new Date(nowMs - 2 * 3_600_000), { relative: true }),
      dateInvalid: init.formatDate('nope'),
      relAuto: init.formatRelativeTime(nowMs - 2 * 3_600_000),
      relUnit: init.formatRelativeTime(nowMs + 86_400_000, { unit: 'day' }),
      relInvalid: init.formatRelativeTime(Number.NaN),
      listConj: init.formatList(['A', 'B', 'C'], { type: 'conjunction' }),
      listDisj: init.formatList(['A', 'B', 'C'], { type: 'disjunction' }),
      listUnit: init.formatList(['A', 'B', 'C'], { type: 'unit' }),
    }
  }),
}
console.log(
  JSON.stringify({
    counts,
    checks,
    fallback: [p.exists('fallback'), p.t('fallback')],
    extras,
  }),
)
