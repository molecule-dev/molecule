/** Export the public TypeScript locale dictionaries into the PHP distribution. */

import assert from 'node:assert/strict'
import { mkdir, readFile, readdir } from 'node:fs/promises'

import { sync } from './lib/catalog.mjs'

const { dependencies } = JSON.parse(
  await readFile(new URL('../tests/published/package.json', import.meta.url), 'utf8'),
)
const source = new URL('../../packages/api/locales/', import.meta.url)
const target = new URL('../packages/', import.meta.url)

const check = process.argv.includes('--check')
const packageDirectories = (await readdir(source, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

if (!check) await mkdir(target, { recursive: true })
const unexpected = new Set((await readdir(target)).filter((file) => file.startsWith('locales-')))
const numericLocales = new Set(['ar-EG', 'ar-SA', 'en-IN', 'es-MX', 'zh-Hant-TW'])
let bundles = 0
let messages = 0
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/

function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function semverLte(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i]
  }
  return true
}

for (const name of packageDirectories) {
  const manifest = JSON.parse(await readFile(new URL(`${name}/package.json`, source), 'utf8'))
  assert.equal(manifest.name, '@molecule/api-locales-' + name)
  const pinned = dependencies[manifest.name]
  const pinTuple = parseSemver(pinned)
  const wsTuple = parseSemver(manifest.version)
  assert.ok(
    pinTuple && wsTuple && semverLte(pinTuple, wsTuple),
    `Refresh the published ${manifest.name} reference (pinned ${pinned}, workspace ${manifest.version})`,
  )
  const index = await readFile(new URL(`${name}/src/index.ts`, source), 'utf8')
  const languages = [...index.matchAll(/^export \* from '\.\/([\w-]+)\.js'$/gm)]
    .map((entry) => entry[1])
    .filter((language) => language !== 'types')
    .sort()
  if (!languages.includes('en') || new Set(languages).size !== languages.length) {
    throw new Error(`Missing English translations or repeated export in ${name}`)
  }
  const entries = {}
  for (const language of languages) {
    numericLocales.add(language === 'zhTW' ? 'zh-TW' : language)
    const url = new URL(`${name}/src/${language}.ts`, source)
    const exports = Object.entries(await import(url.href))
    if (exports.length !== 1)
      throw new Error(`Expected a single translation dictionary in ${url.pathname}`)
    const [identifier, dictionary] = exports[0]
    if (
      typeof dictionary !== 'object' ||
      dictionary === null ||
      Array.isArray(dictionary) ||
      !Object.values(dictionary).every((value) => typeof value === 'string')
    ) {
      throw new Error(`Expected a dictionary of translation strings in ${url.pathname}`)
    }
    entries[language] = { export: identifier, messages: dictionary }
    messages += Object.keys(dictionary).length
  }
  const filename = `locales-${name}`
  unexpected.delete(filename)
  await sync('../packages/' + filename + '/messages.json', entries)
  bundles += languages.length
}
if (unexpected.size) {
  throw new Error(`Obsolete PHP locale catalogs: ${[...unexpected].join(', ')}`)
}
const specialValues = [NaN, Infinity, -Infinity]
const currencyCodes = [
  ...new Set([...Intl.supportedValuesOf('currency'), 'XXX', 'XTS', 'ZZZ']),
].sort()
const unitCodes = [
  ...Intl.supportedValuesOf('unit'),
  'kilometer-per-hour',
  'liter-per-kilometer',
  'meter-per-second',
  'mile-per-hour',
].sort()
const specialFormats = (format) => specialValues.map((value) => format.format(value))
const currencyPatterns = (format) =>
  specialValues.map((value) =>
    format
      .formatToParts(value)
      .map((part) => (part.type === 'currency' ? '{currency}' : part.value))
      .join(''),
  )

const numberSymbols = Object.fromEntries(
  [...numericLocales].sort().map((locale) => {
    const decimal = new Intl.NumberFormat(locale)
    const percent = new Intl.NumberFormat(locale, { style: 'percent' })
    const currency = (code) => new Intl.NumberFormat(locale, { style: 'currency', currency: code })
    const symbol = (value, type) =>
      decimal.formatToParts(value).find((part) => part.type === type).value
    const currencyTemplate = currencyPatterns(currency('ZZZ'))
    const baseline = JSON.stringify(currencyTemplate)
    const currencySymbols = {}
    const currencyVariants = {}
    for (const code of currencyCodes) {
      const format = currency(code)
      if (JSON.stringify(currencyPatterns(format)) !== baseline) {
        currencyVariants[code] = specialFormats(format)
      } else {
        const { value } = format.formatToParts(NaN).find((part) => part.type === 'currency')
        if (value !== code) currencySymbols[code] = value
      }
    }
    return [
      locale,
      {
        nan: symbol(NaN, 'nan'),
        infinity: symbol(Infinity, 'infinity'),
        decimal: specialFormats(decimal),
        percent: specialFormats(percent),
        currencyTemplate,
        currencySymbols,
        currencyVariants,
        units: Object.fromEntries(
          unitCodes.map((unit) => [
            unit,
            specialFormats(new Intl.NumberFormat(locale, { style: 'unit', unit })),
          ]),
        ),
      },
    ]
  }),
)
await sync('number-symbols.json', numberSymbols)
console.log(
  `Checked ${packageDirectories.length} locale packages, ${bundles} dictionaries, and ${messages} messages.`,
)
