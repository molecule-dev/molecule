/** Compare all publicly exported dictionaries, independent of the source tree. */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createSimpleI18nProvider } from '@molecule/api-i18n'

import manifest from './package.json' with { type: 'json' }

const root = fileURLToPath(new URL('./node_modules/', import.meta.url))
const dictionaries = {}
for (const name of Object.keys(manifest.dependencies)) {
  if (!name.startsWith('@molecule/api-locales-')) continue
  const path = realpathSync(fileURLToPath(import.meta.resolve(name)))
  if (!path.startsWith(root)) throw new Error(`Expected published npm tarball for ${name}`)
  dictionaries[name] = await import(name)
}

const provider = createSimpleI18nProvider()
const user = dictionaries['@molecule/api-locales-user']
provider.addTranslations('en', user.en)
provider.addTranslations('zh-TW', user.zhTW)
const samples = [
  ['user.error.notFound', 'zh-TW'],
  ['user.error.passwordTooShort', 'en', { min: 12 }],
  ['user.error.notFound', 'unknown'],
  ['user.notification.newLoginBody', 'en', { deviceName: '{{token}}' }],
  ['missing', 'zh-TW', { value: false }, '{{ value }} {{ missing }}'],
  ['missing', 'en'],
].map(([key, locale, values, defaultValue]) => ({
  key,
  locale,
  values: values ?? null,
  defaultValue: defaultValue ?? null,
  result: provider.t(key, values, { locale, defaultValue }),
}))

process.stdout.write(JSON.stringify({ dictionaries, samples }))
