import { readFileSync } from 'node:fs'
import { createSimpleI18nProvider } from '@molecule/api-i18n-simple'
import { getPluralForm } from '@molecule/api-i18n'
const locales = JSON.parse(readFileSync(0, 'utf8'))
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
console.log(JSON.stringify({ counts, checks, fallback: [p.exists('fallback'), p.t('fallback')] }))
