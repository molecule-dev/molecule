/**
 * Hour formatting for the day timeline — ported from
 * `@molecule/app-day-timeline-react`'s `formatHour`.
 *
 * @module
 */

/**
 * Format a fractional 24h hour as `H AM/PM` (e.g. `9.5` → `9:30 AM`).
 *
 * @param hour - Fractional 24h hour value.
 * @returns A short clock-style label.
 */
export function formatHour(hour: number): string {
  if (!Number.isFinite(hour)) return ''
  const clamped = Math.max(0, hour)
  let hh = Math.floor(clamped)
  let mm = Math.round((clamped - hh) * 60)
  if (mm === 60) {
    hh += 1
    mm = 0
  }
  const period = hh >= 12 ? 'PM' : 'AM'
  const display = ((hh + 11) % 12) + 1
  return mm === 0 ? `${display} ${period}` : `${display}:${String(mm).padStart(2, '0')} ${period}`
}
