import { describe, expect, it } from 'vitest'

import {
  formatChatFullTime,
  formatChatRelativeTime,
  planChatTimestamps,
} from '../components/chat-timestamps-utilities.js'

const NOW = new Date(2026, 8, 13, 12, 0, 0).getTime()

describe('chat-timestamps-utilities invalid date guards', () => {
  it('returns an empty string for non-finite and out-of-range timestamps', () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e16,
      -1e16,
    ]) {
      expect(formatChatRelativeTime(bad, NOW, 'en')).toBe('')
      expect(formatChatFullTime(bad, 'en')).toBe('')
    }
  })

  it('falls back to ms when now is non-finite or out-of-range', () => {
    expect(formatChatRelativeTime(NOW - 60_000, Number.NaN, 'en')).toBe('now')
    expect(formatChatRelativeTime(NOW - 60_000, 1e16, 'en')).toBe('now')
  })

  it('skips invalid and out-of-range slots when planning timestamps', () => {
    const shown = planChatTimestamps(
      [
        { id: 'bad-nan', timestamp: Number.NaN, alwaysShown: true },
        { id: 'bad-range', timestamp: 1e16, alwaysShown: true },
        { id: 'good', timestamp: NOW - 120_000, alwaysShown: true },
      ],
      { visible: true, now: NOW, locale: 'en' },
    )
    expect([...shown]).toEqual(['good'])
  })
})
