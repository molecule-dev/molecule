/**
 * Types for the Svelte day-of-events timeline — the Svelte counterpart of
 * `@molecule/app-day-timeline-react`'s public types, with snippets where React
 * has `ReactNode`.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** A single event positioned on the day axis. */
export interface DayTimelineEvent {
  /** Stable id (used as the render key + `data-event-id`). */
  id: string
  /** Event title (a snippet, or plain text). */
  title: Snippet | string | number
  /** Optional secondary line (location, type, etc.: a snippet, or plain text). */
  subtitle?: Snippet | string | number
  /** Start hour in fractional 24h (e.g. `9.5` = 9:30 AM). */
  startHour: number
  /** End hour in fractional 24h. Must be > `startHour`. */
  endHour: number
  /** Optional accent color (CSS color value). */
  accentColor?: string
  /** Optional click handler. */
  onClick?: () => void
}

/** Props for {@link DayTimeline}. */
export interface DayTimelineProps {
  /** Events to render on the timeline. */
  events: DayTimelineEvent[]
  /** First hour rendered (inclusive). Defaults to `0`. */
  startHour?: number
  /** Last hour rendered (exclusive). Defaults to `24`. */
  endHour?: number
  /**
   * Pixel height per hour. Drives the overall axis size: total height =
   * `(endHour - startHour) * pxPerHour`. Defaults to `60`.
   */
  pxPerHour?: number
  /**
   * Whether to render the axis tick labels (e.g. "9 AM"). Defaults to
   * `true`.
   */
  showAxisLabels?: boolean
  /** `data-mol-id` attribute for AI-agent selectors. */
  dataMolId?: string
  /** Extra classes appended via the ClassMap `cn()` helper. */
  className?: string
  /**
   * Extra content inside the timeline's root, after the event rail (a legend,
   * an add-event row): a snippet (the default content), or plain text.
   * Omitted: nothing extra renders.
   */
  children?: Snippet | string
}
