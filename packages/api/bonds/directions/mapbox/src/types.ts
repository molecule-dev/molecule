/**
 * Configuration types for the Mapbox directions bond.
 *
 * @module
 */

/**
 * How much route geometry to return: `'full'` (every vertex — follows the
 * road at any zoom), `'simplified'` (fewer vertices, smaller responses), or
 * `'none'` (no `geometry` at all).
 */
export type MapboxOverview = 'full' | 'simplified' | 'none'

/** Options for `createProvider()`. */
export interface MapboxDirectionsConfig {
  /** How long one request may take before it is aborted, in milliseconds. Defaults to `MAPBOX_TIMEOUT_MS` (10 s). */
  timeoutMs?: number
  /** Route geometry detail. Defaults to `'full'`. */
  overview?: MapboxOverview
  /**
   * Route `'driving'` with live and historical traffic (Mapbox's
   * `driving-traffic` profile): better arrival times, but a distance matrix
   * then takes at most 10 points instead of 25. Defaults to `false`.
   */
  traffic?: boolean
}
