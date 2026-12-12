import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const core = await import(pathToFileURL(process.env.MOLECULE_TEST_I18N_CORE_JS_MODULE))
const simple = await import(pathToFileURL(process.env.MOLECULE_TEST_I18N_SIMPLE_JS_MODULE))

assert.equal(core.hasProvider(), false)
const unbonded = [
  core.t('absent', { name: 'Rust' }, { defaultValue: 'Hello {{ name }}' }),
  core.t('absent', undefined, { defaultValue: '' }),
  core.hasProvider(),
]

const provider = core.getProvider()
assert.equal(core.getProvider(), provider)
core.registerLocaleModule({
  en: { onlyEnglish: 'English' },
  zhTW: { welcome: '你好，{{ name }}' },
  'ar-SY': { item: 'عنصر', item_one: 'واحد' },
  empty: {},
})
core.addLocale({ code: 'fr', name: 'French', translations: { seeded: 'Bonjour' } })
core.addTranslations('fr', { 'nested.key': 'flat', nested: { key: 'nested' } })
core.addTranslations('fr', { introduced: 'merged' }, 'nested')
core.setLocale('fr')
const fallback = [
  core.hasProvider(),
  core.getLocale(),
  provider.getLocales().map(({ code, name }) => [code, name]),
  core.t('onlyEnglish'),
  provider.exists('onlyEnglish'),
  core.t('seeded'),
  provider.getLocales().find(({ code }) => code === 'fr').translations.seeded,
  core.t('nested.key'),
  core.t('nested.introduced'),
  core.t('welcome', { name: 'Rust' }, { locale: 'zh-TW' }),
  core.getLocale(),
]
core.setLocale('ar-SY')
fallback.push(core.t('item', undefined, { count: 1, locale: '' }), provider.getDirection())
assert.throws(() => core.setLocale('zhTW'), { message: 'Locale "zhTW" not found' })

const custom = simple.createSimpleI18nProvider('en')
custom.addTranslations('en', { note_one: '{{count}} note', note_other: '{{count}} notes' })
core.setProvider(custom)
const bonded = [
  core.getLocale(),
  core.t('note', {}, { count: 1 }),
  core.t('note', {}, { count: 3 }),
]

const locales = ['ar', 'en-US', 'fr', 'lt', 'pl', 'ru', 'zh-TW']
const counts = [-3, -1, 0, 0.0004, 0.0005, 1, 1.0004, 1.0005, 2, 3, 11, 101, 1000000]
const plural = locales.flatMap((locale) => counts.map((count) => core.getPluralForm(count, locale)))
const template = '{{{name}}} {{\uFEFFname}} {{\u0085name}} {{ missing }} {{ invalid-name }} '
const values = { name: 'Rust', zero: -0, large: 1e21, small: -1e-7, number: 1000000000000000100 }
const interpolation = core.interpolate(template + '{{zero}} {{large}} {{small}} {{number}}', values)
process.stdout.write(JSON.stringify({ unbonded, fallback, bonded, plural, interpolation }))
