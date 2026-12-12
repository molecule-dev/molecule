import * as core from '@molecule/api-i18n'
import * as simple from '@molecule/api-i18n-simple'
process.env.TZ = 'UTC'
Date.now = () => Date.UTC(2025, 0, 1)
const initial = [
  core.hasProvider(),
  core.t('unknown', { who: 'visitor' }, { defaultValue: 'Hi {{ who }} {{ missing }}' }),
  core.hasProvider(),
]
core.registerLocaleModule({
  zhTW: { name: '台灣' },
  ignored: [],
  unused: 3,
  void: {},
  bad: { nested: {} },
})
initial.push(core.hasProvider(), core.t('name', undefined, { locale: 'zh-TW' }), core.getLocale())
const rows = []
for (const plural of [false, true]) {
  const p = (plural ? simple : core).createSimpleI18nProvider('en')
  core.setProvider(p)
  let error
  try {
    core.setLocale('missing')
  } catch (e) {
    error = e.message
  }
  core.addTranslations('en', {
    'user.name': 'flat',
    user: { name: 'nested' },
    only: 'fallback',
    cart_one: '{{ count }} item',
    cart_other: '{{count}} items',
  })
  core.addTranslations('en', { a: 'hello {{ who }}', nested: { x: 'a' } }, 'g')
  core.addTranslations('en', { nested: { y: 'b' } }, 'g')
  for (const locale of [
    'en',
    'en-GB',
    'es',
    'fr',
    'de',
    'ar',
    'ru',
    'pl',
    'ja',
    'zh-TW',
    'hi',
    'ko',
    'pt-BR',
    'fa',
    'he',
    'it',
  ]) {
    if (locale !== 'en')
      core.addLocale({ code: locale, name: locale, direction: locale === 'ar' ? 'rtl' : 'ltr' })
    core.setLocale(locale)
    const row = {
      plural,
      locale,
      error,
      direction: p.getDirection(),
      exists: p.exists('only'),
      texts: [],
      numbers: [],
      lists: [],
      dates: [],
      relative: [],
      forms: [],
    }
    for (const key of ['user.name', 'g.a', 'g.nested.x', 'g.nested.y', 'only', 'cart', 'missing']) {
      for (const count of [0, 1, 1.5, 2, 3, 5, 11, 101]) {
        row.texts.push(
          core.t(
            key,
            { who: '$1 John' },
            { count, defaultValue: '?? {{ count }} {{  who }} {{ xxx }}' },
          ),
        )
        row.forms.push(core.getPluralForm(count, locale))
      }
    }
    for (const options of [
      {},
      { style: 'currency', currency: 'USD' },
      { style: 'percent' },
      { useGrouping: false, maximumFractionDigits: 2 },
    ]) {
      for (const n of [0, 0.125, -1.55, 1440, 12345.6789])
        row.numbers.push(core.formatNumber(n, options))
    }
    for (const type of ['conjunction', 'disjunction', 'unit'])
      row.lists.push(p.formatList(['A', 'B', 'C'], { type }))
    for (const options of [
      {},
      { dateStyle: 'long' },
      { dateStyle: 'short' },
      { dateStyle: 'full' },
      { dateStyle: 'medium', timeStyle: 'short' },
    ])
      row.dates.push(core.formatDate(Date.now(), options))
    for (const offset of [-86400000, -60000, -500, 0, 2000, 59999, 60001, 86400000, 31536000000])
      row.relative.push(core.formatRelativeTime(Date.now() + offset))
    for (const unit of ['seconds', 'minute', 'hour', 'days', 'weeks', 'month', 'quarter', 'year'])
      row.relative.push(core.formatRelativeTime(Date.now() + 86400000, { unit }))
    rows.push(row)
  }
}
console.log(JSON.stringify({ initial, rows }))
