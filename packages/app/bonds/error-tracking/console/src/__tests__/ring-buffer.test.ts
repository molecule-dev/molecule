import { describe, expect, it } from 'vitest'

import { createRingBuffer } from '../ring-buffer.js'

describe('createRingBuffer', () => {
  it('returns items oldest first and evicts the oldest when full', () => {
    const buffer = createRingBuffer<number>(3)
    for (const item of [1, 2, 3, 4, 5]) buffer.push(item)
    expect(buffer.toArray()).toEqual([3, 4, 5])
    buffer.push(6)
    expect(buffer.toArray()).toEqual([4, 5, 6])
  })

  it('keeps nothing at capacity 0', () => {
    const buffer = createRingBuffer<number>(0)
    buffer.push(1)
    expect(buffer.toArray()).toEqual([])
  })

  it('empties on clear and fills again in order', () => {
    const buffer = createRingBuffer<number>(2)
    for (const item of [1, 2, 3]) buffer.push(item)
    buffer.clear()
    expect(buffer.toArray()).toEqual([])
    for (const item of [4, 5, 6]) buffer.push(item)
    expect(buffer.toArray()).toEqual([5, 6])
  })
})
