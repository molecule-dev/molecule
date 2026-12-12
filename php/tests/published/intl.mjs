import * as api from '@molecule/api-i18n'
import { createSimpleI18nProvider } from '@molecule/api-i18n-simple'
// Keep exact day and month boundaries deterministic across processes.
Date.now = () => 1767225600000
const results = {}
const setup = [
  ['hasProvider'],
  ['t', 'unknown', { name: 'A' }, { defaultValue: 'Hello {{ name }} {{ missing }}' }],
  ['hasProvider'],
  ['getLocale'],
  ['hasProvider'],
  [
    'registerLocaleModule',
    { zhTW: { title: '歡迎' }, en: { title: 'Hello' }, ignored: {}, other: 3 },
  ],
  ['t', 'title', null, { locale: 'zh-TW' }],
  ['t', 'title'],
]
results.core = setup.map(([method, ...args]) => ({
  method,
  args,
  value: api[method](...args) ?? null,
}))
for (const [kind, p] of [
  ['default', api.createSimpleI18nProvider()],
  ['simple', createSimpleI18nProvider()],
]) {
  const ops = [
    ['getLocale'],
    ['getDirection'],
    [
      'addTranslations',
      'en',
      {
        foo: 'Hi {{ who }}',
        'key.test': 'direct',
        key: { test: 'nested' },
        item: 'base',
        item_one: 'one',
        item_other: '{{count}} items',
      },
    ],
    ['t', 'key.test'],
    ['addTranslations', 'en', { one: 'a' }, 'labels'],
    ['addTranslations', 'en', { two: 'b' }, 'labels'],
    ['t', 'labels.one'],
    ['t', 'labels.two'],
    ['t', 'foo', { who: '世界' }],
    ['setLocale', 'xx'],
    [
      'addLocale',
      { code: 'ar-EG', name: 'Arabic', direction: 'rtl', translations: { welcome: 'hello' } },
    ],
    ['setLocale', 'ar-EG'],
    ['getDirection'],
    ['t', 'welcome'],
    ['exists', 'foo'],
    ['exists', 'welcome'],
    ['t', 'foo', { who: 'visitor' }],
    [
      'addTranslations',
      'ru',
      { item_one: '{{count}} шт.', item_few: 'несколько', item_many: 'много' },
    ],
    ['getLocales'],
    ['setLocale', 'en'],
  ]
  for (const locale of ['en', 'ru', 'ja', 'ar'])
    for (const count of [0, 1, 2, 5, 11, 21, 1.5]) ops.push(['t', 'item', null, { locale, count }])
  for (const locale of ['en', 'fr', 'de', 'ja']) {
    ops.push(
      ['addLocale', { code: locale, name: locale }],
      ['setLocale', locale],
      ['formatNumber', 1234.5678],
      ['formatNumber', 0.25, { style: 'percent' }],
      ['formatNumber', 12.5, { minimumFractionDigits: 2 }],
      ['formatDate', 'invalid'],
      ['formatDate', '2026-03-04T12:34:56Z', { dateStyle: 'long' }],
      ['formatDate', 0],
      ['formatList', ['one', 'two', 'three']],
      ['formatList', ['a', 'b'], { type: 'disjunction' }],
    )
    for (const [delta, options] of [
      [-7200000, { unit: 'hours' }],
      [86400000, {}],
      [-86400000, {}],
      [2592000000, {}],
      [600000, {}],
    ])
      ops.push(['formatRelativeTime', delta, options])
  }
  results[kind] = ops.map(([method, ...args]) => {
    try {
      return {
        method,
        args,
        value:
          p[method](
            ...(method === 'formatRelativeTime' ? [Date.now() + args[0], args[1]] : args),
          ) ?? null,
      }
    } catch (e) {
      return { method, args, error: e.message }
    }
  })
}
results.plurals = ['en', 'ru', 'fr', 'pl', 'ar', 'zh-TW'].flatMap((locale) =>
  [0, 1, 2, 3, 5, 11, 22, 1.25].map((n) => [n, locale, api.getPluralForm(n, locale)]),
)
console.log(JSON.stringify(results))
