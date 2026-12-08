/** Export locale list and relative time patterns from the runtime's ICU data. */

import { readFile, readdir } from 'node:fs/promises'
import { syncData } from './sync-data.mjs'

const source = new URL('../locales/data/', import.meta.url)
const target = new URL('../core/i18n/formats.json', import.meta.url)
const locales = new Set(['en'])
for (const file of (await readdir(source)).sort()) {
  if (!file.endsWith('.json')) continue
  const catalog = JSON.parse(await readFile(new URL(file, source), 'utf8'))
  for (const locale of Object.keys(catalog)) locales.add(locale)
}

const units = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']
const listTypes = ['conjunction', 'disjunction', 'unit']
const probes = [
  ...Array.from({ length: 201 }, (_, count) => count),
  0.5,
  1.5,
  1000,
  10000,
  100000,
  1000000,
]

function listPattern(formatter, count, finalWord) {
  const probes = Array.from({ length: count }, (_, index) => `\uE000${index}\uE001`)
  if (finalWord !== undefined) probes[count - 1] = finalWord
  const output = ['']
  for (const part of formatter.formatToParts(probes)) {
    if (part.type === 'element') output.push('')
    else output[output.length - 1] += part.value
  }
  return output
}

function relativePatterns(locale) {
  const always = new Intl.RelativeTimeFormat(locale, { numeric: 'always' })
  const auto = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const rules = new Intl.PluralRules(locale)
  return Object.fromEntries(
    units.map((unit) => {
      const fixed = {}
      for (const count of [-2, -1, 0, 1, 2]) {
        const parts = auto.formatToParts(count, unit)
        if (parts.every((part) => part.unit === undefined)) {
          fixed[count] = parts.map((part) => part.value).join('')
        }
      }

      const past = {}
      const future = {}
      for (const count of probes) {
        const category = rules.select(count)
        if (category in future) continue
        for (const [data, sign] of [
          [past, -1],
          [future, 1],
        ]) {
          const parts = always.formatToParts(sign * count, unit)
          const firstNumber = parts.findIndex((part) => part.unit !== undefined)
          const lastNumber = parts.findLastIndex((part) => part.unit !== undefined)
          data[category] =
            firstNumber === -1
              ? [parts.map((part) => part.value).join('')]
              : [
                  parts
                    .slice(0, firstNumber)
                    .map((part) => part.value)
                    .join(''),
                  parts
                    .slice(lastNumber + 1)
                    .map((part) => part.value)
                    .join(''),
                ]
        }
      }
      if (!Object.hasOwn(past, 'other') || !Object.hasOwn(future, 'other')) {
        throw new Error(`Missing relative-time fallback for ${locale}, ${unit}`)
      }
      return [unit, { fixed, past, future }]
    }),
  )
}

const lines = []
for (const locale of [...locales].sort()) {
  const language = new Intl.Locale(locale).language
  const alternate = {}
  const list = Object.fromEntries(
    listTypes.map((type) => {
      const formatter = new Intl.ListFormat(locale, { type })
      if (language === 'es' && type !== 'unit') {
        const finalWord = type === 'conjunction' ? 'Ignacio' : 'Olga'
        alternate[type] = [2, 3, 5].map((count) => listPattern(formatter, count, finalWord))
      }
      if (language === 'he' && type === 'conjunction') {
        alternate[type] = [2, 3, 5].map((count) => listPattern(formatter, count, 'דוד'))
      }
      return [type, [2, 3, 5].map((count) => listPattern(formatter, count))]
    }),
  )
  const value = { list, alternate, relative: relativePatterns(locale) }
  lines.push(`  ${JSON.stringify(locale.toLowerCase())}: ${JSON.stringify(value)}`)
}
await syncData(target, `{\n${lines.join(',\n')}\n}\n`)
console.log(`Checked locale formatting data for ${locales.size} languages.`)
