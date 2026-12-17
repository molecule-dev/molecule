/**
 * Fixed-capacity ring buffer, used for breadcrumbs and recorded events.
 *
 * @module
 */

/**
 * A buffer that keeps the newest `capacity` items; pushing onto a full
 * buffer overwrites the oldest item in O(1).
 */
export interface RingBuffer<T> {
  /**
   * Adds an item, evicting the oldest one when full. No-op at capacity 0.
   *
   * @param item - The item to add.
   */
  push(item: T): void

  /**
   * Copies the items out, oldest first.
   *
   * @returns The items, oldest first.
   */
  toArray(): T[]

  /** Removes every item. */
  clear(): void
}

/**
 * Creates a ring buffer.
 *
 * @param capacity - Most items kept; values below 1 keep nothing.
 * @returns The buffer.
 */
export const createRingBuffer = <T>(capacity: number): RingBuffer<T> => {
  let items: T[] = []
  let oldest = 0
  return {
    push(item: T): void {
      if (capacity < 1) return
      if (items.length < capacity) {
        items.push(item)
        return
      }
      items[oldest] = item
      oldest = (oldest + 1) % capacity
    },
    toArray(): T[] {
      return [...items.slice(oldest), ...items.slice(0, oldest)]
    },
    clear(): void {
      items = []
      oldest = 0
    },
  }
}
