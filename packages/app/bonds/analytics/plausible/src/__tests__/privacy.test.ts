import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getIgnoreReason, isDoNotTrackEnabled, PLAUSIBLE_OPT_OUT_KEY } from '../privacy.js'
import { stubBrowser } from './helpers.js'

beforeEach(() => {
  vi.resetAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PLAUSIBLE_OPT_OUT_KEY', () => {
  it("is the key of Plausible's own self-exclusion flag", () => {
    expect(PLAUSIBLE_OPT_OUT_KEY).toBe('plausible_ignore')
  })
})

describe('isDoNotTrackEnabled', () => {
  it.each(['1', 'yes'])('is true for navigator.doNotTrack = %s', (signal) => {
    stubBrowser({ navigator: { doNotTrack: signal } })
    expect(isDoNotTrackEnabled()).toBe(true)
  })

  it('reads the older msDoNotTrack and window.doNotTrack spellings', () => {
    stubBrowser({ navigator: { msDoNotTrack: '1' } })
    expect(isDoNotTrackEnabled()).toBe(true)
    stubBrowser()
    vi.stubGlobal('doNotTrack', '1')
    expect(isDoNotTrackEnabled()).toBe(true)
  })

  it.each([['0'], ['unspecified'], [null], [undefined]])(
    'is false for navigator.doNotTrack = %s',
    (signal) => {
      stubBrowser({ navigator: { doNotTrack: signal } })
      expect(isDoNotTrackEnabled()).toBe(false)
    },
  )

  it('is false without a navigator', () => {
    vi.stubGlobal('navigator', undefined)
    expect(isDoNotTrackEnabled()).toBe(false)
  })
})

describe('getIgnoreReason', () => {
  it('sends from an ordinary page', () => {
    stubBrowser({ href: 'https://app.example.com/' })
    expect(getIgnoreReason()).toBeUndefined()
    expect(getIgnoreReason({})).toBeUndefined()
  })

  it('skips outside a browser page', () => {
    expect(typeof location).toBe('undefined')
    expect(getIgnoreReason()).toBe('no-browser')
    expect(getIgnoreReason({ trackLocalhost: true, respectDoNotTrack: false })).toBe('no-browser')
  })

  it.each([
    'http://localhost:5173/',
    'http://127.0.0.1:3000/',
    'http://127.1/',
    'http://[::1]:8080/',
    'file:///home/me/app/index.html',
  ])('skips the local page %s', (href) => {
    stubBrowser({ href })
    expect(getIgnoreReason()).toBe('localhost')
  })

  it('does not treat a hostname that only starts like localhost as local', () => {
    stubBrowser({ href: 'https://localhost.example.com/' })
    expect(getIgnoreReason()).toBeUndefined()
    stubBrowser({ href: 'https://127.example.com/' })
    expect(getIgnoreReason()).toBeUndefined()
  })

  it('skips an automated browser', () => {
    stubBrowser({ navigator: { webdriver: true } })
    expect(getIgnoreReason()).toBe('automation')
  })

  it('sends from localhost and automated browsers with trackLocalhost', () => {
    stubBrowser({ href: 'http://localhost:5173/' })
    expect(getIgnoreReason({ trackLocalhost: true })).toBeUndefined()
    stubBrowser({ navigator: { webdriver: true } })
    expect(getIgnoreReason({ trackLocalhost: true })).toBeUndefined()
  })

  it('skips a Do-Not-Track visitor unless respectDoNotTrack is false', () => {
    stubBrowser({ navigator: { doNotTrack: '1' } })
    expect(getIgnoreReason()).toBe('do-not-track')
    expect(getIgnoreReason({ respectDoNotTrack: true })).toBe('do-not-track')
    expect(getIgnoreReason({ respectDoNotTrack: false })).toBeUndefined()
  })

  it('still honors Do-Not-Track on localhost with trackLocalhost', () => {
    stubBrowser({ href: 'http://localhost/', navigator: { doNotTrack: '1' } })
    expect(getIgnoreReason({ trackLocalhost: true })).toBe('do-not-track')
  })
})
