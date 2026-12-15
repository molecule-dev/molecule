/**
 * The paced publisher and the release's publish-stage estimate must agree on
 * the pacing, and the estimate must account for the waiting the publisher
 * actually does. 217 packages at 20 s pacing is 72 minutes of deliberate sleep
 * — the old static 12-minute stage estimate called that an over-run at 24
 * minutes (Release run 40233129539).
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PUBLISH_BURST_COUNT,
  DEFAULT_PUBLISH_BURST_DELAY_S,
  DEFAULT_PUBLISH_DELAY_S,
  envPublishBurstCount,
  envPublishBurstDelaySeconds,
  envPublishDelaySeconds,
  estimatePublishMinutes,
  publishIntervalMs,
  remainingIntervalMs,
} from '../lib/publish-pacing.mjs'

/** The publish stage's own static estimate, from release.mjs's STAGE_ETA. */
const BASE_MINUTES = 12

describe('envPublishDelaySeconds', () => {
  it('reads the same fallback the publisher always used', () => {
    expect(DEFAULT_PUBLISH_DELAY_S).toBe(10)
    expect(DEFAULT_PUBLISH_BURST_COUNT).toBe(40)
    expect(DEFAULT_PUBLISH_BURST_DELAY_S).toBe(2)
    // The Release workflow's blank input, an explicit "0", a non-number and an
    // absent variable all mean the default — `Number(value) || default`,
    // exactly as publish-paced.mjs computed it before this module existed.
    expect(envPublishDelaySeconds(undefined)).toBe(DEFAULT_PUBLISH_DELAY_S)
    expect(envPublishDelaySeconds('')).toBe(DEFAULT_PUBLISH_DELAY_S)
    expect(envPublishDelaySeconds('0')).toBe(DEFAULT_PUBLISH_DELAY_S)
    expect(envPublishDelaySeconds('soon')).toBe(DEFAULT_PUBLISH_DELAY_S)
  })

  it('honours a configured pace and burst overrides', () => {
    expect(envPublishDelaySeconds('60')).toBe(60)
    expect(envPublishDelaySeconds('5')).toBe(5)
    expect(envPublishBurstCount(undefined)).toBe(DEFAULT_PUBLISH_BURST_COUNT)
    expect(envPublishBurstCount('0')).toBe(0)
    expect(envPublishBurstCount('25')).toBe(25)
    expect(envPublishBurstDelaySeconds(undefined)).toBe(DEFAULT_PUBLISH_BURST_DELAY_S)
    expect(envPublishBurstDelaySeconds('4')).toBe(4)
  })
})

describe('fixed-interval and burst pacing', () => {
  it('uses burst interval for leading packages and sustained interval afterwards', () => {
    expect(publishIntervalMs({ attempted: 1, delaySeconds: 10 })).toBe(2000)
    expect(publishIntervalMs({ attempted: 40, delaySeconds: 10 })).toBe(2000)
    expect(publishIntervalMs({ attempted: 41, delaySeconds: 10 })).toBe(10000)
    expect(publishIntervalMs({ attempted: 1, delaySeconds: 1 })).toBe(1000)
    expect(publishIntervalMs({ attempted: 1, delaySeconds: 10, burstCount: 0 })).toBe(10000)
  })

  it('subtracts publish + confirmation latency from the interval and never returns negative', () => {
    expect(remainingIntervalMs(1000, 10000, 5200)).toBe(5800)
    expect(remainingIntervalMs(1000, 2000, 4500)).toBe(0)
    expect(remainingIntervalMs(1000, 0, 1000)).toBe(0)
  })
})

describe('estimatePublishMinutes', () => {
  it('covers a fleet wave at the default pace with leading burst (the 217-package case)', () => {
    // 40 × 2 s + 177 × 10 s = 1850 s = 30.8 min -> 31 min.
    const minutes = estimatePublishMinutes({
      pending: 217,
      delaySeconds: DEFAULT_PUBLISH_DELAY_S,
      baseMinutes: BASE_MINUTES,
    })
    expect(minutes).toBe(31)
    expect(minutes).toBeGreaterThan(BASE_MINUTES * 2)
  })

  it('keeps the stage normal estimate for a small or empty wave', () => {
    const at = (pending: number) =>
      estimatePublishMinutes({
        pending,
        delaySeconds: DEFAULT_PUBLISH_DELAY_S,
        baseMinutes: BASE_MINUTES,
      })
    expect(at(0)).toBe(BASE_MINUTES)
    expect(at(1)).toBe(BASE_MINUTES)
    expect(at(40)).toBe(BASE_MINUTES)
    // 40 × 2 s + 64 × 10 s = 720 s = 12 min exactly; 105 pkgs -> 730 s -> 13 min.
    expect(at(104)).toBe(BASE_MINUTES)
    expect(at(105)).toBe(13)
  })

  it('follows a custom configured pace', () => {
    const at = (delaySeconds: number) =>
      estimatePublishMinutes({ pending: 217, delaySeconds, baseMinutes: BASE_MINUTES })
    expect(at(60)).toBe(179) // ceil((40*2 + 177*60)/60)
    expect(at(25)).toBe(76) // ceil((40*2 + 177*25)/60)
    expect(at(5)).toBe(17) // ceil((40*2 + 177*5)/60)
    expect(
      estimatePublishMinutes({
        pending: 217,
        delaySeconds: 20,
        baseMinutes: BASE_MINUTES,
        burstCount: 0,
      }),
    ).toBe(73)
  })

  it('never estimates below the stage normal estimate', () => {
    for (const pending of [0, 1, 10, 217, 1000]) {
      for (const delaySeconds of [1, 10, 20, 60]) {
        expect(
          estimatePublishMinutes({ pending, delaySeconds, baseMinutes: BASE_MINUTES }),
        ).toBeGreaterThanOrEqual(BASE_MINUTES)
      }
    }
  })

  it('treats an unusable pending count or pace as no pacing, never NaN', () => {
    const at = (pending: number, delaySeconds: number) =>
      estimatePublishMinutes({ pending, delaySeconds, baseMinutes: BASE_MINUTES })
    expect(at(Number.NaN, 10)).toBe(BASE_MINUTES)
    expect(at(-3, 10)).toBe(BASE_MINUTES)
    expect(at(217, Number.NaN)).toBe(BASE_MINUTES)
    expect(at(217, 0)).toBe(BASE_MINUTES)
    expect(at(217, -5)).toBe(BASE_MINUTES)
  })
})
