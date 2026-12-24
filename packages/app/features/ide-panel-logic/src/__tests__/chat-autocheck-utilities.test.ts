import { describe, expect, it } from 'vitest'

import {
  AUTO_CHECK_IDLE,
  autoCheckReducer,
  DEFAULT_AUTO_CHECK_SECONDS,
  isAutoCheckActive,
  parseAutoCheckCommand,
  resolveAutoCheckSeconds,
} from '../components/chat-autocheck-utilities.js'

describe('parseAutoCheckCommand', () => {
  it('parses /autocheck with and without seconds', () => {
    expect(parseAutoCheckCommand('/autocheck')).toEqual({ seconds: null })
    expect(parseAutoCheckCommand('  /AutoCheck  ')).toEqual({ seconds: null })
    expect(parseAutoCheckCommand('/autocheck 15')).toEqual({ seconds: 15 })
    expect(parseAutoCheckCommand('/autocheck 0')).toEqual({ seconds: 0 })
    expect(parseAutoCheckCommand('/autocheckx')).toBeNull()
    expect(parseAutoCheckCommand('/autocheck -5')).toBeNull()
    expect(parseAutoCheckCommand('autocheck 15')).toBeNull()
  })
})

describe('resolveAutoCheckSeconds', () => {
  it('defaults to 15s (DEFAULT_AUTO_CHECK_SECONDS) when unset and honors explicit 0', () => {
    expect(DEFAULT_AUTO_CHECK_SECONDS).toBe(15)
    expect(resolveAutoCheckSeconds(undefined)).toBe(DEFAULT_AUTO_CHECK_SECONDS)
    expect(resolveAutoCheckSeconds(null)).toBe(DEFAULT_AUTO_CHECK_SECONDS)
    expect(resolveAutoCheckSeconds(Number.NaN)).toBe(DEFAULT_AUTO_CHECK_SECONDS)
    expect(resolveAutoCheckSeconds(0)).toBe(0)
    expect(resolveAutoCheckSeconds(-2)).toBe(0)
    expect(resolveAutoCheckSeconds(8.7)).toBe(8)
  })
})

describe('autoCheckReducer', () => {
  it('arms on verification_pending, counts down, and transitions to running on the final tick', () => {
    let s = autoCheckReducer(AUTO_CHECK_IDLE, { type: 'hydrate', seconds: 3 })
    expect(s.status).toBe('idle')
    expect(isAutoCheckActive(s)).toBe(false)

    s = autoCheckReducer(s, {
      type: 'arm',
      changedPaths: ['api/src/index.ts'],
      integrationMode: false,
      conversationId: 'c1',
    })
    expect(s.status).toBe('counting')
    expect(s.remaining).toBe(3)
    expect(isAutoCheckActive(s)).toBe(true)

    s = autoCheckReducer(s, { type: 'tick' })
    expect(s.remaining).toBe(2)
    s = autoCheckReducer(s, { type: 'tick' })
    expect(s.remaining).toBe(1)
    s = autoCheckReducer(s, { type: 'tick' })
    expect(s.status).toBe('running')
    expect(s.remaining).toBeNull()
    expect(isAutoCheckActive(s)).toBe(true)

    s = autoCheckReducer(s, { type: 'done' })
    expect(s.status).toBe('idle')
    expect(s.delaySeconds).toBe(3)
    expect(isAutoCheckActive(s)).toBe(false)
  })

  it('pauses on typing, ignores ticks while paused, and resumes cleanly', () => {
    let s = autoCheckReducer(AUTO_CHECK_IDLE, {
      type: 'arm',
      changedPaths: ['app/src/App.tsx'],
    })
    s = autoCheckReducer(s, { type: 'pause' })
    expect(s.paused).toBe(true)
    const before = s
    expect(autoCheckReducer(s, { type: 'tick' })).toBe(before)

    s = autoCheckReducer(s, { type: 'resume' })
    expect(s.paused).toBe(false)
    expect(s.remaining).toBe(DEFAULT_AUTO_CHECK_SECONDS)
  })

  it('supports immediate start (Check now) and cancel without losing configured delay', () => {
    let s = autoCheckReducer(AUTO_CHECK_IDLE, { type: 'set', seconds: 10 })
    s = autoCheckReducer(s, { type: 'arm', changedPaths: ['a.ts'] })
    s = autoCheckReducer(s, { type: 'start' })
    expect(s.status).toBe('running')

    s = autoCheckReducer(s, { type: 'cancel' })
    expect(s.status).toBe('idle')
    expect(s.delaySeconds).toBe(10)
    expect(s.changedPaths).toEqual([])
  })

  it('does not arm when delaySeconds is 0 or changedPaths is empty', () => {
    const immediate = autoCheckReducer(AUTO_CHECK_IDLE, { type: 'hydrate', seconds: 0 })
    expect(autoCheckReducer(immediate, { type: 'arm', changedPaths: ['a.ts'] }).status).toBe('idle')
    expect(autoCheckReducer(AUTO_CHECK_IDLE, { type: 'arm', changedPaths: [] }).status).toBe('idle')
  })
})
