/**
 * Configuration types for the OSRM directions bond.
 *
 * @module
 */

import type { TravelMode } from '@molecule/api-directions'

/**
 * How much route geometry to return: `'full'` (every vertex — follows the
 * road at any zoom), `'simplified'` (fewer vertices, smaller responses), or
 * `'none'` (no `geometry` at all).
 */
export type OsrmOverview = 'full' | 'simplified' | 'none'

/** Options for `createProvider()`. */
export interface OsrmDirectionsConfig {
  /** How long one request may take before it is aborted, in milliseconds. Defaults to `OSRM_TIMEOUT_MS` (10 s). */
  timeoutMs?: number
  /** Route geometry detail. Defaults to `'full'`. */
  overview?: OsrmOverview
  /**
   * The profile path segment sent for each mode (`/route/v1/{profile}/…`).
   * Defaults to the mode name (`driving`, `walking`, `cycling`). osrm-routed
   * itself ignores it; set it when a proxy in front of several instances
   * routes on other names (e.g. `{ walking: 'foot', cycling: 'bike' }`).
   * Letters, digits, `-` and `_` only.
   */
  profiles?: Partial<Record<TravelMode, string>>
  /**
   * The `User-Agent` header. The public demo server's usage policy requires
   * one that identifies the application. Defaults to `OSRM_DEFAULT_USER_AGENT`.
   */
  userAgent?: string
}
