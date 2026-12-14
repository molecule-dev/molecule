/**
 * Internal types for the in-memory rate limit provider.
 *
 * @module
 */

/**
 * A single rate limit bucket entry tracking token consumption within a window.
 */
export interface MemoryBucket {
  /** Number of tokens consumed in the current window. */
  consumed: number

  /** Timestamp (ms since epoch) when the current window started. */
  windowStart: number

  /** Window duration (ms) this bucket was created with. */
  windowMs: number

  /** Maximum requests allowed within this bucket's window. */
  max: number

  /** Optional colon-namespaced scope bucket for per-scope capacity isolation. */
  scope?: string | null
}
