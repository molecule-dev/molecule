/**
 * Resolving a time-zone name (caller input or a parsed `TZID`) to an IANA
 * zone the runtime knows, or to UTC.
 *
 * @module
 */

import { isKnownTimezone } from './datetime.js'
import { WINDOWS_ZONES } from './windows-zones.js'

/** A resolved zone: UTC itself, or an IANA zone with its own rules. */
export type ResolvedZone = { kind: 'utc' } | { kind: 'iana'; tz: string }

/** Upper-cased zone names that mean UTC (times are written with `Z`). */
const UTC_NAMES = new Set([
  'Z',
  'UTC',
  'UCT',
  'GMT',
  'GMT0',
  'GMT+0',
  'GMT-0',
  'ZULU',
  'UNIVERSAL',
  'GREENWICH',
  'ETC/UTC',
  'ETC/UCT',
  'ETC/GMT',
  'ETC/GMT0',
  'ETC/GMT+0',
  'ETC/GMT-0',
  'ETC/ZULU',
  'ETC/UNIVERSAL',
  'ETC/GREENWICH',
])

const WINDOWS_ZONES_UPPER = new Map(
  Object.entries(WINDOWS_ZONES).map(([windows, iana]) => [windows.toUpperCase(), iana]),
)

/**
 * Classifies an IANA-or-alias name, restoring the database's letter case
 * (`america/new_york` → `America/New_York`).
 *
 * @param name - A zone name `Intl` accepts.
 * @returns UTC for the UTC aliases, else the IANA zone.
 */
const classify = (name: string): ResolvedZone => {
  if (UTC_NAMES.has(name.toUpperCase())) return { kind: 'utc' }
  const resolved = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone
  return { kind: 'iana', tz: resolved.toUpperCase() === name.toUpperCase() ? resolved : name }
}

/**
 * Resolves a name without the cache.
 *
 * @param trimmed - The trimmed, non-empty zone name.
 * @returns The resolved zone, or `undefined`.
 */
const resolveUncached = (trimmed: string): ResolvedZone | undefined => {
  if (UTC_NAMES.has(trimmed.toUpperCase())) return { kind: 'utc' }
  if (isKnownTimezone(trimmed)) return classify(trimmed)
  if (trimmed.startsWith('/')) {
    const segments = trimmed.split('/').filter(Boolean)
    for (let take = Math.min(3, segments.length); take >= 1; take--) {
      const candidate = segments.slice(-take).join('/')
      if (isKnownTimezone(candidate)) return classify(candidate)
    }
  }
  const windows = WINDOWS_ZONES[trimmed] ?? WINDOWS_ZONES_UPPER.get(trimmed.toUpperCase())
  return windows && isKnownTimezone(windows) ? classify(windows) : undefined
}

const resolved = new Map<string, ResolvedZone | null>()
const MAX_CACHED_NAMES = 1000

/**
 * Resolves a zone name: UTC aliases (`UTC`, `Etc/UTC`, `GMT`, `Z`), IANA
 * names the runtime knows (`America/New_York`), globally unique ids that end
 * in one (`/mozilla.org/20070129_1/America/New_York`), and Outlook's Windows
 * ids (`Pacific Standard Time` → `America/Los_Angeles`).
 *
 * @param name - The zone name.
 * @returns The resolved zone, or `undefined` when none of those match.
 */
export const resolveZoneName = (name: string): ResolvedZone | undefined => {
  const trimmed = name.trim()
  if (!trimmed) return undefined
  const cached = resolved.get(trimmed)
  if (cached !== undefined) return cached ?? undefined
  const result = resolveUncached(trimmed)
  if (resolved.size >= MAX_CACHED_NAMES) resolved.clear()
  resolved.set(trimmed, result ?? null)
  return result
}
