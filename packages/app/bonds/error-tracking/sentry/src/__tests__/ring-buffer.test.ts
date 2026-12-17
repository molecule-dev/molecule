import { describe, expect, it } from 'vitest'

import { createRingBuffer } from '../ring-buffer.js'

describe('createRingBuffer', () => {
  it('returns items oldest first while below capacity', () => {
    const buffer = createRingBuffer<number>(3)
    buffer.push(1)
    buffer.push(2)
    expect(buffer.toArray()).toEqual([1, 2])
  })

  it('evicts the oldest items once full, across several wraps', () => {
    const buffer = createRingBuffer<number>(3)
    for (let value = 1; value <= 8; value++) buffer.push(value)
    expect(buffer.toArray()).toEqual([6, 7, 8])
  })

  it('keeps nothing at capacity 0 or below', () => {
    for (const capacity of [0, -1]) {
      const buffer = createRingBuffer<number>(capacity)
      buffer.push(1)
      expect(buffer.toArray()).toEqual([])
    }
  })

  it('returns a copy that later pushes do not change', () => {
    const buffer = createRingBuffer<number>(2)
    buffer.push(1)
    const snapshot = buffer.toArray()
    buffer.push(2)
    buffer.push(3)
    expect(snapshot).toEqual([1])
  })
})
