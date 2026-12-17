/**
 * Evaluates a parsed `VTIMEZONE` component (RFC 5545 §3.6.5), for `TZID`s the
 * runtime's IANA database does not know (Outlook's "Customized Time Zone",
 * Lotus Notes display names). Supports the observance forms real files use:
 * `DTSTART`, `RDATE` lists, and yearly `RRULE`s with `BYMONTH`, `BYDAY`,
 * `BYMONTHDAY`, `INTERVAL`, `UNTIL` and `COUNT`.
 *
 * @module
 */

import type { ContentLine } from './content-line.js'
import {
  DAY_MS,
  daysInMonth,
  parseICalDate,
  parseICalDateTime,
  parseOffset,
  utcMs,
  wallFromUtc,
  wallMs,
  type WallTime,
} from './datetime.js'

/** A yearly observance rule. */
interface YearlyRule {
  /** Year step. */
  interval: number
  /** `BYMONTH`, when given. */
  months?: number[]
  /** `BYDAY` entries; `n` is 0 for "every such weekday". */
  byDay?: { n: number; weekday: number }[]
  /** `BYMONTHDAY`, negative counting from the month's end. */
  byMonthDay?: number[]
  /** Last allowed onset (ms), from `UNTIL` or `COUNT`. */
  end?: number
}

/** One compiled `STANDARD` / `DAYLIGHT` observance. */
interface Observance {
  /** Local wall time of `DTSTART`. */
  start: WallTime
  /** Onset instant of `DTSTART` (ms). */
  startAt: number
  /** `TZOFFSETFROM`, seconds. */
  from: number
  /** `TZOFFSETTO`, seconds. */
  to: number
  /** Onset instants listed by `RDATE`. */
  rdates: number[]
  /** The yearly rule, when supported. */
  rule?: YearlyRule
}

/** A compiled zone. */
export interface CompiledZone {
  /**
   * The offset in effect at an instant.
   *
   * @param ms - Milliseconds since the epoch.
   * @returns Seconds east of UTC.
   */
  offsetAt(ms: number): number
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** Most years a `COUNT`-limited rule is enumerated to find its last onset. */
const MAX_COUNT_YEARS = 1000

/**
 * Onset instants of a rule in one year (before `startAt` / `end` filtering).
 *
 * @param obs - The observance.
 * @param rule - Its rule.
 * @param year - The year.
 * @returns Onset instants (ms).
 */
const ruleOnsets = (obs: Observance, rule: YearlyRule, year: number): number[] => {
  if (year < obs.start.year || (year - obs.start.year) % rule.interval !== 0) return []
  const onsets: number[] = []
  for (const month of rule.months ?? [obs.start.month]) {
    const length = daysInMonth(year, month)
    let days: number[]
    if (rule.byDay) {
      days = []
      const firstWeekday = new Date(utcMs(year, month, 1)).getUTCDay()
      for (const { n, weekday } of rule.byDay) {
        const firstDay = 1 + ((weekday - firstWeekday + 7) % 7)
        const all: number[] = []
        for (let day = firstDay; day <= length; day += 7) all.push(day)
        const pick = n === 0 ? all : [n > 0 ? all[n - 1] : all[all.length + n]]
        for (const day of pick) if (day !== undefined) days.push(day)
      }
      if (rule.byMonthDay) {
        const allowed = new Set(rule.byMonthDay.map((day) => (day < 0 ? length + 1 + day : day)))
        days = days.filter((day) => allowed.has(day))
      }
    } else if (rule.byMonthDay) {
      days = rule.byMonthDay.map((day) => (day < 0 ? length + 1 + day : day))
    } else {
      days = [obs.start.day]
    }
    for (const day of days) {
      if (day < 1 || day > length) continue
      onsets.push(
        utcMs(year, month, day, obs.start.hour, obs.start.minute, obs.start.second) -
          obs.from * 1000,
      )
    }
  }
  return onsets.sort((a, b) => a - b)
}

/**
 * Parses an observance `RRULE`; anything but a yearly rule with the
 * supported parts returns `undefined` (the observance then uses `DTSTART`
 * and `RDATE` only).
 *
 * @param value - The `RRULE` value.
 * @param from - The observance's `TZOFFSETFROM` (for a local `UNTIL`).
 * @returns The rule, before `COUNT` is resolved, plus the count.
 */
const parseRule = (
  value: string,
  from: number,
): { rule: YearlyRule; count?: number } | undefined => {
  const parts = new Map<string, string>()
  for (const part of value.toUpperCase().split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) parts.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim())
  }
  if (parts.get('FREQ') !== 'YEARLY') return undefined
  const supported = new Set([
    'FREQ',
    'INTERVAL',
    'BYMONTH',
    'BYDAY',
    'BYMONTHDAY',
    'UNTIL',
    'COUNT',
    'WKST',
  ])
  if ([...parts.keys()].some((key) => !supported.has(key))) return undefined
  const numbers = (text: string | undefined): number[] | undefined =>
    text === undefined ? undefined : text.split(',').map(Number)
  const rule: YearlyRule = { interval: Number(parts.get('INTERVAL') ?? 1) }
  const months = numbers(parts.get('BYMONTH'))
  const monthDays = numbers(parts.get('BYMONTHDAY'))
  if (months) rule.months = months
  if (monthDays) rule.byMonthDay = monthDays
  const byDay = parts.get('BYDAY')
  if (byDay) {
    rule.byDay = []
    for (const entry of byDay.split(',')) {
      const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(entry.trim())
      if (!match) return undefined
      rule.byDay.push({ n: Number(match[1] ?? 0), weekday: WEEKDAYS.indexOf(match[2]!) })
    }
  }
  const valid =
    Number.isInteger(rule.interval) &&
    rule.interval >= 1 &&
    (rule.months ?? []).every((month) => Number.isInteger(month) && month >= 1 && month <= 12) &&
    (rule.byMonthDay ?? []).every(
      (day) => Number.isInteger(day) && day !== 0 && Math.abs(day) <= 31,
    )
  if (!valid) return undefined
  const until = parts.get('UNTIL')
  if (until) {
    const dateTime = parseICalDateTime(until)
    const date = dateTime ? undefined : parseICalDate(until)
    if (dateTime) rule.end = wallMs(dateTime.wall) - (dateTime.utc ? 0 : from * 1000)
    else if (date) rule.end = utcMs(date.year, date.month, date.day) + DAY_MS - 1000 - from * 1000
    else return undefined
  }
  const count = parts.get('COUNT')
  if (count !== undefined) {
    const total = Number(count)
    return Number.isInteger(total) && total >= 1 ? { rule, count: total } : undefined
  }
  return { rule }
}

/**
 * Reads one observance's properties.
 *
 * @param props - The observance's content lines.
 * @returns The observance, or `undefined` when DTSTART or an offset is missing.
 */
const compileObservance = (props: ContentLine[]): Observance | undefined => {
  const get = (name: string): ContentLine | undefined => props.find((prop) => prop.name === name)
  const start = get('DTSTART') && parseICalDateTime(get('DTSTART')!.value)
  const from = get('TZOFFSETFROM') && parseOffset(get('TZOFFSETFROM')!.value)
  const to = get('TZOFFSETTO') && parseOffset(get('TZOFFSETTO')!.value)
  if (!start || from === undefined || to === undefined) return undefined
  const obs: Observance = {
    start: start.wall,
    startAt: wallMs(start.wall) - from * 1000,
    from,
    to,
    rdates: [],
  }
  for (const prop of props) {
    if (prop.name !== 'RDATE') continue
    for (const item of prop.value.split(',')) {
      const text = item.split('/')[0]!
      const dateTime = parseICalDateTime(text)
      const date = dateTime ? undefined : parseICalDate(text)
      if (dateTime) obs.rdates.push(wallMs(dateTime.wall) - (dateTime.utc ? 0 : from * 1000))
      else if (date) obs.rdates.push(utcMs(date.year, date.month, date.day) - from * 1000)
    }
  }
  const rrule = get('RRULE')
  const parsed = rrule && parseRule(rrule.value, from)
  if (parsed) {
    obs.rule = parsed.rule
    if (parsed.count !== undefined) {
      // DTSTART is the first of the COUNT onsets; find the last one.
      let remaining = parsed.count - 1
      let last = obs.startAt
      for (
        let year = obs.start.year;
        remaining > 0 && year < obs.start.year + MAX_COUNT_YEARS;
        year++
      ) {
        for (const onset of ruleOnsets(obs, parsed.rule, year)) {
          if (onset <= obs.startAt || (parsed.rule.end !== undefined && onset > parsed.rule.end))
            continue
          last = onset
          if (--remaining === 0) break
        }
      }
      if (remaining === 0) parsed.rule.end = Math.min(last, parsed.rule.end ?? Infinity)
    }
  }
  return obs
}

/**
 * The latest onset of an observance at or before an instant.
 *
 * @param obs - The observance.
 * @param ms - The instant.
 * @returns The onset instant, or `-Infinity`.
 */
const latestOnset = (obs: Observance, ms: number): number => {
  let best = obs.startAt <= ms ? obs.startAt : -Infinity
  for (const rdate of obs.rdates) if (rdate <= ms && rdate > best) best = rdate
  const rule = obs.rule
  if (!rule || obs.startAt > ms) return best
  const limit = Math.min(ms, rule.end ?? Infinity)
  const year = wallFromUtc(limit).year
  for (let candidate = year + 1; candidate >= year - Math.min(rule.interval, 10); candidate--) {
    for (const onset of ruleOnsets(obs, rule, candidate)) {
      if (onset <= limit && onset >= obs.startAt && onset > best) best = onset
    }
  }
  return best
}

/**
 * Compiles a `VTIMEZONE` from its observances.
 *
 * @param observances - Each `STANDARD` / `DAYLIGHT` sub-component's lines.
 * @returns The compiled zone, or `undefined` when no observance is usable.
 */
export const compileVTimezone = (observances: ContentLine[][]): CompiledZone | undefined => {
  const compiled = observances
    .map(compileObservance)
    .filter((obs): obs is Observance => obs !== undefined)
  if (compiled.length === 0) return undefined
  const earliest = compiled.reduce((a, b) => (b.startAt < a.startAt ? b : a))
  return {
    offsetAt: (ms: number): number => {
      let best = -Infinity
      let offset = earliest.from
      for (const obs of compiled) {
        const onset = latestOnset(obs, ms)
        if (onset > best) {
          best = onset
          offset = obs.to
        }
      }
      return offset
    },
  }
}
