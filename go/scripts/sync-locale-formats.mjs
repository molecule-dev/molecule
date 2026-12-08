/** Export locale list and relative time patterns from the runtime's ICU data. */

import { readFile, readdir } from 'node:fs/promises'
import { syncData } from './sync-data.mjs'

const source = new URL('../locales/data/', import.meta.url)
const target = new URL('../core/i18n/formats.json', import.meta.url)
const locales = new Set([
  'en',
  'en-GB',
  'en-US',
  'en-CA',
  'en-AU',
  'fr-CA',
  'pt-BR',
  'pt-PT',
  'es-419',
  'es-MX',
  'zh-CN',
  'zh-HK',
  'hi-IN',
  'ar-EG',
  'fa-IR',
  'th-TH',
])
for (const file of (await readdir(source)).sort()) {
  if (!file.endsWith('.json')) continue
  const catalog = JSON.parse(await readFile(new URL(file, source), 'utf8'))
  for (const locale of Object.keys(catalog)) locales.add(locale)
}

const units = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']
const listTypes = ['conjunction', 'disjunction', 'unit']
const numberUnits = [
  ...Intl.supportedValuesOf('unit'),
  'kilometer-per-hour',
  'mile-per-hour',
  'meter-per-second',
]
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

const numericParts = new Set(['integer', 'fraction', 'group', 'decimal', 'infinity', 'nan'])

function numberAffixes(formatter, value) {
  const parts = formatter.formatToParts(value)
  const first = parts.findIndex((part) => numericParts.has(part.type))
  const last = parts.findLastIndex((part) => numericParts.has(part.type))
  const markup = (part) => (part.type === 'currency' ? '\uE010' : part.value)
  return [
    parts.slice(0, first).map(markup).join(''),
    parts
      .slice(last + 1)
      .map(markup)
      .join(''),
  ]
}

function numericLayout(locale, options = {}) {
  const formatter = new Intl.NumberFormat(locale, {
    ...options,
    useGrouping: 'always',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })
  const auto = new Intl.NumberFormat(locale, options)
  const parts = formatter.formatToParts(1234567890.5)
  const groups = parts
    .filter((part) => part.type === 'integer')
    .map(({ value }) => [...value].length)
  const separator = (type) => parts.find((item) => item.type === type)?.value ?? ''
  const firstGroup = (format) => {
    for (let digits = 3; digits <= 7; digits++) {
      const sample = 10 ** (digits - 1 - (options.style === 'percent' ? 2 : 0))
      if (format.formatToParts(sample).some((part) => part.type === 'group')) return digits
    }
    return 20
  }
  return {
    decimal: separator('decimal'),
    group: separator('group'),
    primary: groups.at(-1),
    secondary: groups.at(-2) ?? groups.at(-1),
    auto: firstGroup(auto),
    always: firstGroup(formatter),
    positive: numberAffixes(formatter, 12.3),
    negative: numberAffixes(formatter, -12.3),
  }
}

function numericPatterns(locale) {
  const plain = new Intl.NumberFormat(locale, { useGrouping: false })
  const currency = { style: 'currency', currency: 'USD' }
  const rules = new Intl.PluralRules(locale)
  const representatives = {}
  for (const count of probes) {
    const form = rules.select(count)
    if (!Object.hasOwn(representatives, form)) representatives[form] = count
  }
  const units = Object.fromEntries(
    numberUnits.map((unit) => {
      const formatter = new Intl.NumberFormat(locale, { style: 'unit', unit })
      const forms = Object.entries(representatives).map(([form, count]) => [
        form,
        [numberAffixes(formatter, count), numberAffixes(formatter, -count)],
      ])
      return [unit, Object.fromEntries(forms)]
    }),
  )
  const symbol = (value, type) =>
    plain.formatToParts(value).find((part) => part.type === type)?.value ?? ''
  return {
    digits: Array.from({ length: 10 }, (_, n) => plain.format(n)),
    nan: symbol(NaN, 'nan'),
    infinity: symbol(Infinity, 'infinity'),
    decimal: numericLayout(locale),
    percent: numericLayout(locale, { style: 'percent' }),
    currency: numericLayout(locale, currency),
    currencyCode: numericLayout(locale, { ...currency, currencyDisplay: 'code' }),
    units,
  }
}

const dateStyles = ['', 'short', 'medium', 'long', 'full']
const clockSample = new Date('2006-11-09T15:04:05Z')

function exactDateParts(formatter, date) {
  const parts = formatter.formatToParts(date)
  const formatted = formatter.format(date)
  if (parts.reduce((length, part) => length + part.value.length, 0) !== formatted.length) {
    throw new Error('Date formatter and part lengths disagree')
  }
  let offset = 0
  return parts.map(({ type, value }) => {
    const end = offset + value.length
    const part = { type, value: formatted.slice(offset, end) }
    offset = end
    return part
  })
}

function datePatterns(locale) {
  const calendar = new Intl.DateTimeFormat(locale).resolvedOptions().calendar
  const numeric = new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    numberingSystem: 'latn',
    month: 'numeric',
    day: 'numeric',
  })
  const samples = Array.from({ length: 366 }, (_, day) => {
    const date = new Date(Date.UTC(2024, 0, day + 1, 15, 4, 5))
    if (calendar !== 'persian') {
      return {
        date,
        day: date.getUTCDate(),
        month: date.getUTCMonth() + 1,
        weekday: date.getUTCDay(),
      }
    }
    const parts = numeric.formatToParts(date)
    return {
      date,
      day: Number(parts.find((p) => p.type === 'day').value.match(/[0-9]+/)[0]),
      month: Number(parts.find((p) => p.type === 'month').value.match(/[0-9]+/)[0]),
      weekday: date.getUTCDay(),
    }
  })
  const choices = (dateStyle, timeStyle) => ({
    timeZone: 'UTC',
    dateStyle: dateStyle || undefined,
    timeStyle: timeStyle || undefined,
  })
  const dates = Object.fromEntries(
    dateStyles.map((dateStyle) => {
      const formatter = new Intl.DateTimeFormat(locale, choices(dateStyle, ''))
      const table = { day: [], month: [], weekday: [] }
      for (const sample of samples) {
        for (const part of exactDateParts(formatter, sample.date)) {
          if (!Object.hasOwn(table, part.type)) continue
          const index = sample[part.type] - (part.type === 'weekday' ? 0 : 1)
          table[part.type][index] = part.value
        }
      }
      return [dateStyle, table]
    }),
  )
  const times = Object.fromEntries(
    dateStyles.filter(Boolean).map((timeStyle) => {
      const formatter = new Intl.DateTimeFormat(locale, choices('', timeStyle))
      const table = { hour: [], dayPeriod: [] }
      for (let hour = 0; hour < 24; hour++) {
        const time = new Date(clockSample)
        time.setUTCHours(hour)
        for (const part of exactDateParts(formatter, time)) {
          if (Object.hasOwn(table, part.type)) table[part.type][hour] = part.value
        }
      }
      return [timeStyle, table]
    }),
  )
  const fixedParts = new Set(['literal', 'timeZoneName', 'era'])
  const variableWidth = new Set(['year', 'minute', 'second'])
  const oldSample = new Date(clockSample)
  oldSample.setUTCFullYear(-106)
  const encode = (parts) =>
    parts.map(({ type, value }) => {
      if (fixedParts.has(type)) return [type, value]
      if (variableWidth.has(type)) return [type, String([...value].length)]
      return [type]
    })
  const layouts = Object.fromEntries(
    dateStyles.flatMap((dateStyle) =>
      dateStyles.map((timeStyle) => {
        const formatter = new Intl.DateTimeFormat(locale, choices(dateStyle, timeStyle))
        const current = encode(exactDateParts(formatter, clockSample))
        const ancient = encode(exactDateParts(formatter, oldSample))
        return [`${dateStyle}/${timeStyle}`, { current, ancient }]
      }),
    ),
  )
  return { calendar, layouts, dates, times }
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
  const value = {
    list,
    alternate,
    relative: relativePatterns(locale),
    number: numericPatterns(locale),
    date: datePatterns(locale),
  }
  lines.push(`  ${JSON.stringify(locale.toLowerCase())}: ${JSON.stringify(value)}`)
}
await syncData(target, `{\n${lines.join(',\n')}\n}\n`)
console.log(`Checked locale formatting data for ${locales.size} languages.`)
