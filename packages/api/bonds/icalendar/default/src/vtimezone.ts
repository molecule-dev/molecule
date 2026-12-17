/**
 * Builds the `VTIMEZONE` component RFC 5545 §3.6.5 requires for every `TZID`
 * a calendar uses, from the runtime's IANA time-zone database (`Intl`).
 *
 * Where the zone follows one yearly rule across the years the events need
 * (and the seven years after them), the component holds one `RRULE`
 * observance per transition — the form Google, Apple and Outlook write.
 * Otherwise it lists each transition explicitly with `RDATE`.
 *
 * @module
 */

import { formatContentLine } from './content-line.js'
import {
  DAY_MS,
  daysInMonth,
  formatOffset,
  formatWall,
  offsetInZone,
  utcMs,
  wallFromUtc,
  type WallTime,
} from './datetime.js'
import { escapeText } from './text.js'

/** A change of UTC offset. */
interface Transition {
  /** Instant of the change (ms). */
  at: number
  /** Offset before, seconds east of UTC. */
  from: number
  /** Offset after, seconds east of UTC. */
  to: number
}

/** An observance onset, ready to write. */
interface Onset extends Transition {
  /** `DAYLIGHT` rather than `STANDARD`. */
  daylight: boolean
  /** Abbreviation (`EST`), when the runtime has a letters-only one. */
  name?: string
  /** Local wall time of the onset, in the `from` offset. */
  local: WallTime
}

/** Years past the last covered year a derived yearly rule must also hold for. */
const RULE_VERIFY_YEARS = 7

/** How far ahead a summer-time offset must revert to count as daylight time. */
const DAYLIGHT_LOOKAHEAD_MS = 400 * DAY_MS

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

const transitionCache = new Map<string, Transition[]>()
const MAX_CACHED_YEARS = 5000

/**
 * Finds a zone's offset changes during one UTC year by sampling daily and
 * bisecting each change to the second.
 *
 * @param tz - IANA zone name.
 * @param year - UTC year.
 * @returns The year's transitions, in order.
 */
const transitionsInYear = (tz: string, year: number): Transition[] => {
  const key = `${tz}|${year}`
  const cached = transitionCache.get(key)
  if (cached) return cached
  const end = utcMs(year + 1, 1, 1)
  const found: Transition[] = []
  let at = utcMs(year, 1, 1)
  let offset = offsetInZone(at, tz)
  while (at < end) {
    const next = Math.min(at + DAY_MS, end)
    const nextOffset = offsetInZone(next, tz)
    if (nextOffset !== offset) {
      let low = at
      let high = next
      while (high - low > 1000) {
        const mid = low + Math.floor((high - low) / 2000) * 1000
        if (offsetInZone(mid, tz) === offset) low = mid
        else high = mid
      }
      found.push({ at: high, from: offset, to: nextOffset })
      offset = nextOffset
    }
    at = next
  }
  if (transitionCache.size >= MAX_CACHED_YEARS) transitionCache.clear()
  transitionCache.set(key, found)
  return found
}

/**
 * Transitions within a window after an instant.
 *
 * @param tz - IANA zone name.
 * @param after - Exclusive start (ms).
 * @param within - Window length (ms).
 * @returns The transitions, in order.
 */
const transitionsAfter = (tz: string, after: number, within: number): Transition[] => {
  const first = wallFromUtc(after).year
  const last = wallFromUtc(after + within).year
  const out: Transition[] = []
  for (let year = first; year <= last; year++) {
    for (const transition of transitionsInYear(tz, year)) {
      if (transition.at > after && transition.at <= after + within) out.push(transition)
    }
  }
  return out
}

const nameFormatters = new Map<string, Intl.DateTimeFormat>()

/** Locales tried, in order, for a zone abbreviation (`EST` from en-US, `CET` from en-GB). */
const ABBREVIATION_LOCALES = ['en-US', 'en-GB']

/**
 * The zone's letters-only abbreviation at an instant (`EST`, `CEST`), if the
 * runtime has one; numeric ones (`GMT+1`) are skipped.
 *
 * @param tz - IANA zone name.
 * @param at - Instant (ms).
 * @returns The abbreviation, or `undefined`.
 */
const zoneAbbreviation = (tz: string, at: number): string | undefined => {
  for (const locale of ABBREVIATION_LOCALES) {
    const key = `${locale}|${tz}`
    let formatter = nameFormatters.get(key)
    if (!formatter) {
      if (nameFormatters.size >= 2000) nameFormatters.clear()
      formatter = new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: 'short' })
      nameFormatters.set(key, formatter)
    }
    const name = formatter
      .formatToParts(new Date(at))
      .find((part) => part.type === 'timeZoneName')?.value
    if (name && /^[A-Z]{2,5}$/.test(name)) return name
  }
  return undefined
}

/**
 * Turns a transition (or a synthetic onset with `from === to`) into an onset.
 * An offset counts as daylight time when it is above the one before it and
 * drops back below it within ~13 months; a permanent change is standard time.
 *
 * @param tz - IANA zone name.
 * @param transition - The change.
 * @returns The onset.
 */
const toOnset = (tz: string, transition: Transition): Onset => {
  const ahead = transitionsAfter(tz, transition.at, DAYLIGHT_LOOKAHEAD_MS)
  const daylight =
    transition.to > transition.from
      ? ahead.some((later) => later.to < later.from && later.to <= transition.from)
      : transition.to === transition.from && ahead.some((later) => later.to < transition.to)
  const name = zoneAbbreviation(tz, transition.at)
  return {
    ...transition,
    daylight,
    ...(name ? { name } : {}),
    local: wallFromUtc(transition.at + transition.from * 1000),
  }
}

/** A yearly rule written as an observance `RRULE`. */
interface YearlyRule {
  /** The `RRULE` value. */
  rrule: string
}

/**
 * Derives the yearly `RRULE` that reproduces one onset per year, trying
 * "nth weekday", "last weekday", "weekday within a 7-day window" and "fixed
 * day of month" in that order.
 *
 * @param locals - The onset's local time in each verified year.
 * @returns The rule, or `undefined` when no form fits every year.
 */
const deriveRule = (locals: WallTime[]): YearlyRule | undefined => {
  const [first] = locals
  if (!first) return undefined
  const sameClock = locals.every(
    (local) =>
      local.month === first.month &&
      local.hour === first.hour &&
      local.minute === first.minute &&
      local.second === first.second,
  )
  if (!sameClock) return undefined
  const weekday = (local: WallTime): number =>
    new Date(utcMs(local.year, local.month, local.day)).getUTCDay()
  const prefix = `FREQ=YEARLY;BYMONTH=${first.month}`
  const firstWeekday = weekday(first)
  if (locals.every((local) => weekday(local) === firstWeekday)) {
    const code = WEEKDAYS[firstWeekday]!
    const nth = Math.ceil(first.day / 7)
    if (nth <= 4 && locals.every((local) => Math.ceil(local.day / 7) === nth)) {
      return { rrule: `${prefix};BYDAY=${nth}${code}` }
    }
    if (locals.every((local) => local.day + 7 > daysInMonth(local.year, local.month))) {
      return { rrule: `${prefix};BYDAY=-1${code}` }
    }
    const days = locals.map((local) => local.day)
    const low = Math.min(...days)
    const high = Math.max(...days)
    if (high - low <= 6) {
      const startDay = Math.max(1, high - 6)
      const window = Array.from({ length: 7 }, (_, i) => startDay + i).filter((day) => day <= 31)
      return { rrule: `${prefix};BYMONTHDAY=${window.join(',')};BYDAY=${code}` }
    }
    return undefined
  }
  return locals.every((local) => local.day === first.day)
    ? { rrule: `${prefix};BYMONTHDAY=${first.day}` }
    : undefined
}

/**
 * Groups onsets that share kind, offsets and abbreviation.
 *
 * @param onsets - The onsets.
 * @returns Groups keyed by kind/offsets/name, in first-seen order.
 */
const groupOnsets = (onsets: Onset[]): Map<string, Onset[]> => {
  const groups = new Map<string, Onset[]>()
  for (const onset of onsets) {
    const key = `${onset.daylight}|${onset.from}|${onset.to}|${onset.name ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), onset])
  }
  return groups
}

/**
 * Tries the all-`RRULE` form: every group must occur exactly once in each of
 * `years`, by one derivable yearly rule.
 *
 * @param tz - IANA zone name.
 * @param years - Covered years plus the verification years, ascending.
 * @param firstYear - The first covered year (where the observances start).
 * @returns The observances, or `undefined` when no rule fits.
 */
const ruleObservances = (
  tz: string,
  years: number[],
  firstYear: number,
): { onset: Onset; rrule: string }[] | undefined => {
  const onsets = years.flatMap((year) => transitionsInYear(tz, year)).map((t) => toOnset(tz, t))
  const observances: { onset: Onset; rrule: string }[] = []
  for (const group of groupOnsets(onsets).values()) {
    const localYears = group.map((onset) => onset.local.year)
    if (localYears.length !== years.length || localYears.some((year, i) => year !== years[i])) {
      return undefined
    }
    const rule = deriveRule(group.map((onset) => onset.local))
    const start = group.find((onset) => onset.local.year === firstYear)
    if (!rule || !start) return undefined
    observances.push({ onset: start, rrule: rule.rrule })
  }
  return observances
}

/**
 * Splits sorted years into runs of consecutive years.
 *
 * @param years - Ascending, unique years.
 * @returns `[first, last]` pairs.
 */
const yearRuns = (years: number[]): [number, number][] => {
  const runs: [number, number][] = []
  for (const year of years) {
    const last = runs[runs.length - 1]
    if (last && year === last[1] + 1) last[1] = year
    else runs.push([year, year])
  }
  return runs
}

/**
 * Lists every onset in the covered years explicitly, adding a synthetic
 * onset at the start of each run of years whose offset differs from the one
 * in effect (and always at the very start).
 *
 * @param tz - IANA zone name.
 * @param years - Covered years, ascending.
 * @returns The onsets, in order.
 */
const explicitOnsets = (tz: string, years: number[]): Onset[] => {
  const onsets: Onset[] = []
  let current: number | undefined
  for (const [first, last] of yearRuns(years)) {
    const start = utcMs(first, 1, 1)
    const offset = offsetInZone(start, tz)
    if (offset !== current) onsets.push(toOnset(tz, { at: start, from: offset, to: offset }))
    current = offset
    for (let year = first; year <= last; year++) {
      for (const transition of transitionsInYear(tz, year)) {
        onsets.push(toOnset(tz, transition))
        current = transition.to
      }
    }
  }
  return onsets
}

/**
 * Writes one observance sub-component.
 *
 * @param onset - Its first onset.
 * @param extra - `RRULE` or `RDATE` lines to add.
 * @returns The content lines.
 */
const observanceLines = (onset: Onset, extra: string[]): string[] => {
  const kind = onset.daylight ? 'DAYLIGHT' : 'STANDARD'
  return [
    `BEGIN:${kind}`,
    formatContentLine('DTSTART', formatWall(onset.local)),
    formatContentLine('TZOFFSETFROM', formatOffset(onset.from)),
    formatContentLine('TZOFFSETTO', formatOffset(onset.to)),
    ...(onset.name ? [formatContentLine('TZNAME', escapeText(onset.name))] : []),
    ...extra,
    `END:${kind}`,
  ]
}

/**
 * Builds the `VTIMEZONE` component for an IANA zone, valid for every instant
 * in the given UTC years.
 *
 * @param tz - IANA zone name (already validated; safe as `paramtext`).
 * @param coveredYears - UTC years that event times (and recurrences) fall in.
 * @returns The component's folded content lines.
 */
export const buildVTimezone = (tz: string, coveredYears: number[]): string[] => {
  const years = [...new Set(coveredYears)].sort((a, b) => a - b)
  const firstYear = years[0]!
  const lastYear = years[years.length - 1]!
  const verifyYears = [
    ...years,
    ...Array.from({ length: RULE_VERIFY_YEARS }, (_, i) => lastYear + 1 + i),
  ]
  const hasTransitions = years.some((year) => transitionsInYear(tz, year).length > 0)

  let body: string[]
  const rules = hasTransitions ? ruleObservances(tz, verifyYears, firstYear) : undefined
  if (rules) {
    body = rules
      .sort((a, b) => a.onset.at - b.onset.at)
      .flatMap(({ onset, rrule }) => observanceLines(onset, [formatContentLine('RRULE', rrule)]))
  } else {
    const groups = [...groupOnsets(explicitOnsets(tz, years)).values()].sort(
      (a, b) => a[0]!.at - b[0]!.at,
    )
    body = groups.flatMap(([first, ...rest]) =>
      observanceLines(
        first!,
        rest.map((onset) => formatContentLine('RDATE', formatWall(onset.local))),
      ),
    )
  }

  return [
    'BEGIN:VTIMEZONE',
    formatContentLine('TZID', tz),
    formatContentLine('X-LIC-LOCATION', tz),
    ...body,
    'END:VTIMEZONE',
  ]
}
