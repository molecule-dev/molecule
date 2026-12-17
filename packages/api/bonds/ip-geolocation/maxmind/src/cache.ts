/**
 * A small in-memory LRU cache with a per-entry time-to-live.
 *
 * @module
 */

/** One cached value and the time it stops being served. */
interface CacheEntry<V> {
  value: V
  expiresAt: number
}

/**
 * Least-recently-used cache whose entries also expire after a fixed TTL.
 * Reading an entry marks it recently used; writing past `maxEntries` evicts
 * the least recently used one, so memory stays bounded however many distinct
 * addresses are looked up.
 */
export class LruTtlCache<V> {
  /** The most entries kept. */
  readonly maxEntries: number
  /** How long an entry is served after it was written, in milliseconds. */
  readonly ttlMs: number
  readonly #now: () => number
  /** Entries in recency order: the first key is the least recently used. */
  readonly #entries = new Map<string, CacheEntry<V>>()

  /**
   * Creates an empty cache.
   * @param maxEntries - The most entries kept; a positive integer.
   * @param ttlMs - How long an entry is served, in milliseconds; a positive finite number.
   * @param now - The clock, in epoch milliseconds (defaults to the current `Date.now()`, read on each call).
   * @throws {RangeError} When `maxEntries` or `ttlMs` is out of range.
   */
  constructor(maxEntries: number, ttlMs: number, now: () => number = () => Date.now()) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`cache maxEntries must be a positive integer, got ${maxEntries}`)
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`cache ttlMs must be a positive number of milliseconds, got ${ttlMs}`)
    }
    this.maxEntries = maxEntries
    this.ttlMs = ttlMs
    this.#now = now
  }

  /** The number of entries held, including expired ones not yet evicted. */
  get size(): number {
    return this.#entries.size
  }

  /**
   * Returns a fresh entry's value and marks it most recently used.
   * @param key - The entry key.
   * @returns The value, or `undefined` when the key is absent or expired.
   */
  get(key: string): V | undefined {
    const entry = this.#entries.get(key)
    if (entry === undefined) return undefined
    this.#entries.delete(key)
    if (entry.expiresAt <= this.#now()) return undefined
    this.#entries.set(key, entry)
    return entry.value
  }

  /**
   * Stores a value as the most recently used entry, evicting the least
   * recently used entries beyond `maxEntries`.
   * @param key - The entry key.
   * @param value - The value to store.
   */
  set(key: string, value: V): void {
    this.#entries.delete(key)
    this.#entries.set(key, { value, expiresAt: this.#now() + this.ttlMs })
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value
      if (oldest === undefined) break
      this.#entries.delete(oldest)
    }
  }

  /** Removes every entry. */
  clear(): void {
    this.#entries.clear()
  }
}
