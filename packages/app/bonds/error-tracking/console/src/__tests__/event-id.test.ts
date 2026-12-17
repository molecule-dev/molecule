import { afterEach, describe, expect, it, vi } from 'vitest'

import { createEventId } from '../event-id.js'

const UUID_V4_HEX = /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/

describe('createEventId', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns 32 lowercase hex characters of a v4 UUID, unique per call', () => {
    const first = createEventId()
    expect(first).toMatch(UUID_V4_HEX)
    expect(createEventId()).not.toBe(first)
  })

  it('falls back to getRandomValues, then Math.random, keeping the v4 shape', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array): Uint8Array => bytes.fill(0xff),
    })
    expect(createEventId()).toBe('ffffffffffff4fffbfffffffffffffff')

    vi.stubGlobal('crypto', undefined)
    expect(createEventId()).toMatch(UUID_V4_HEX)
  })
})
