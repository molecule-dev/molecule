import * as C from '@molecule/api-i18n'
import * as S from '@molecule/api-i18n-simple'
process.env.TZ = 'UTC'
const now = 1700000000000
Date.now = () => now
const result = {
  fallback: [
    C.hasProvider(),
    C.t('absent', { v: 2 }, { defaultValue: 'value {{v}} {{ missing }}' }),
    C.hasProvider(),
  ],
}
const langs = ['en', 'de', 'fr', 'pl', 'ja', 'ar', 'zh-TW']
const counts = [0, 1, 2, 3, 5, 11, 21, 23, 100, 1.5]
result.plurals = langs.flatMap((l) => counts.map((n) => [n, l, C.getPluralForm(n, l)]))
for (const [mode, api] of [
  ['core', C],
  ['simple', S],
]) {
  const p = api.createSimpleI18nProvider()
  const cases = (result[mode] = [])
  const call = (op, ...args) => {
    const row = { op, args: structuredClone(args) }
    try {
      row.value = structuredClone(p[op](...args)) ?? null
    } catch (e) {
      row.error = e.message
    }
    cases.push(row)
  }
  call('getLocale')
  call('getLocales')
  call('setLocale', 'xx')
  call('addLocale', {
    code: 'ar',
    name: 'Arabic',
    direction: 'rtl',
    translations: { hello: 'مرحبا' },
  })
  call('addTranslations', 'en', {
    hello: 'Hello {{name}}',
    'a.b': 'flat',
    a: { b: 'nested' },
    box: { label: 'Box' },
    missing: 'English',
  })
  call('addTranslations', 'en', { title: 'Title' }, 'box')
  call('addTranslations', 'fr', { hello: 'Bonjour {{name}}' })
  call('setLocale', 'fr')
  call('exists', 'missing')
  call('t', 'missing')
  call('t', 'a.b')
  call('t', 'box.label')
  call('t', 'box.title')
  call('t', 'hello', { name: 'Ada' })
  call('t', 'hello', { name: 'Ada' }, { locale: 'ar' })
  call('t', 'absent', { v: 2 }, { defaultValue: 'value {{v}} {{ missing }}' })
  call('getLocales')
  for (const lang of langs) {
    call(
      'addTranslations',
      lang,
      Object.fromEntries(
        ['zero', 'one', 'two', 'few', 'many', 'other'].map((form) => [
          'n_' + form,
          form + ' {{count}}',
        ]),
      ),
    )
    call('setLocale', lang)
    call('getDirection')
    for (const count of counts) call('t', 'n', {}, { count })
    call('t', 'n', { count: 42 }, { count: 1 })
    for (const options of [
      {},
      { style: 'percent' },
      { style: 'currency', currency: 'EUR' },
      { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2 },
    ])
      call('formatNumber', 1234.125, options)
    for (const type of ['conjunction', 'disjunction', 'unit'])
      call('formatList', ['red', 'green', 'blue'], { type })
    for (const options of [
      {},
      { dateStyle: 'long' },
      { dateStyle: 'short' },
      { timeStyle: 'short' },
    ])
      call('formatDate', '2025-03-05T16:30:00Z', options)
    for (const [delta, options] of [
      [86399999, {}],
      [86400000, {}],
      [-120000, {}],
      [7200000, { unit: 'hours' }],
      [0, {}],
    ]) {
      call('formatRelativeTime', now + delta, options)
      cases.at(-1).args[0] = delta
    }
    call('formatDate', 'invalid')
  }
}
console.log(JSON.stringify(result))
