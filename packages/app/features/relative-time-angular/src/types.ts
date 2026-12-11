/**
 * Types of `@molecule/app-relative-time-angular` — the Angular counterpart of
 * `@molecule/app-relative-time-react`, with the same props and DOM.
 *
 * @module
 */

import type { RelativeTimeStyle } from './formatRelativeTime.js'

/** Props accepted by the {@link RelativeTime} component. */
export interface RelativeTimeProps {
  /** ISO string, Date, or epoch ms. */
  date: Date | string | number
  /**
   * Locale override. Defaults to the app's active locale (`useLocale()`), so the
   * label follows a locale switch; an explicit `locale` still wins.
   */
  locale?: string
  /** Output width (`'long'`, `'short'`, `'narrow'`, or `'compact'` e.g. `"5m ago"`). Defaults to `'long'`. */
  formatStyle?: RelativeTimeStyle
  /** Auto-refresh interval (ms). Defaults to 60_000 (1 min). Set 0 to disable. */
  refreshMs?: number
  /** When provided, renders the absolute date in a `title` attribute for hover tooltip. */
  titleLocale?: string
  /** Extra classes (applies to the surrounding `<time>` element). */
  className?: string
}
