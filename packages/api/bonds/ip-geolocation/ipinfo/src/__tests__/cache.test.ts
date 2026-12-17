/**
 * Tests for the in-memory LRU / TTL cache.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { LruTtlCache } from '../cache.js'

/**
 * Builds a cache driven by a hand-advanced clock.
 * @param maxEntries - The cache size.
 * @param ttlMs - The entry lifetime.
 * @returns The cache and a function that advances its clock.
 */
const withClock = (
  maxEntries: number,
  ttlMs: number,
): { cache: LruTtlCache<string>; advance: (ms: number) => void } => {
  let now = 1_000
  return {
    cache: new LruTtlCache<string>(maxEntries, ttlMs, () => now),
    advance: (ms) => {
      now += ms
    },
  }
}

describe('LruTtlCache', () => {
  it('returns stored values and undefined for absent keys', () => {
    const { cache } = withClock(10, 1_000)
    cache.set('a', 'A')

    expect(cache.get('a')).toBe('A')
    expect(cache.get('b')).toBeUndefined()
    expect(cache.size).toBe(1)
  })

  it('expires an entry once its TTL has passed and drops it', () => {
    const { cache, advance } = withClock(10, 1_000)
    cache.set('a', 'A')

    advance(999)
    expect(cache.get('a')).toBe('A')
    advance(1)
    expect(cache.get('a')).toBeUndefined()
    expect(cache.size).toBe(0)
  })

  it('restarts the TTL when a key is written again', () => {
    const { cache, advance } = withClock(10, 1_000)
    cache.set('a', 'A')
    advance(800)
    cache.set('a', 'A2')
    advance(800)

    expect(cache.get('a')).toBe('A2')
  })

  it('evicts the least recently used entry beyond maxEntries', () => {
    const { cache } = withClock(2, 1_000)
    cache.set('a', 'A')
    cache.set('b', 'B')
    expect(cache.get('a')).toBe('A') // `a` is now the most recently used
    cache.set('c', 'C')

    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe('A')
    expect(cache.get('c')).toBe('C')
    expect(cache.size).toBe(2)
  })

  it('clear() removes every entry', () => {
    const { cache } = withClock(10, 1_000)
    cache.set('a', 'A')
    cache.clear()

    expect(cache.get('a')).toBeUndefined()
    expect(cache.size).toBe(0)
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects maxEntries %d', (maxEntries) => {
    expect(() => new LruTtlCache(maxEntries, 1_000)).toThrow(RangeError)
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('rejects ttlMs %d', (ttlMs) => {
    expect(() => new LruTtlCache(10, ttlMs)).toThrow(RangeError)
  })

  it('reads the global clock on each call by default', () => {
    const realNow = Date.now
    let now = 5_000
    Date.now = () => now
    try {
      const cache = new LruTtlCache<string>(10, 100)
      cache.set('a', 'A')
      now += 100
      expect(cache.get('a')).toBeUndefined()
    } finally {
      Date.now = realNow
    }
  })
})
