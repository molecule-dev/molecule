/**
 * End-to-end check of failure telemetry with the REAL `trackBondFailure`, when
 * Segment is itself the bonded analytics provider: a failed call emits one
 * `bond.failure` event through Segment, and that event's own failure is never
 * reported again (no request storm during a Segment outage).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetBondFailureThrottleForTests, setProvider } from '@molecule/api-analytics'

import { createProvider, SegmentApiError } from '../index.js'

const mockFetch = vi.fn<typeof fetch>()

const bodyOf = (index: number): Record<string, unknown> =>
  JSON.parse(String(mockFetch.mock.calls[index]?.[1]?.body)) as Record<string, unknown>

beforeEach(() => {
  vi.resetAllMocks()
  resetBondFailureThrottleForTests()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('SEGMENT_WRITE_KEY', 'wk_test')
  vi.stubEnv('SEGMENT_BASE_URL', '')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('bond.failure through a bonded Segment provider', () => {
  it('sends one bond.failure event for a failed call and stops when that also fails', async () => {
    mockFetch.mockImplementation(async () => new Response('', { status: 500 }))
    const segment = createProvider({ maxRetries: 0 })
    setProvider(segment)

    await expect(segment.identify({ userId: 'u_1' })).rejects.toThrow(SegmentApiError)

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))
    // Let any (wrongly) chained report run before asserting nothing followed.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mockFetch).toHaveBeenCalledTimes(2)

    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://api.segment.io/v1/identify')
    expect(String(mockFetch.mock.calls[1]?.[0])).toBe('https://api.segment.io/v1/track')
    expect(bodyOf(1)).toMatchObject({
      type: 'track',
      event: 'bond.failure',
      anonymousId: 'anonymous',
      properties: {
        bond: 'analytics-segment',
        operation: 'identify',
        errorName: 'SegmentHttp500',
      },
    })
    // The payload and write key never reach the telemetry event.
    expect(JSON.stringify(bodyOf(1))).not.toContain('wk_test')
    expect(JSON.stringify(bodyOf(1))).not.toContain('u_1')
  })

  it('records the bond.failure event when Segment recovers', async () => {
    mockFetch
      .mockImplementationOnce(async () => {
        throw new TypeError('fetch failed')
      })
      .mockImplementation(async () => new Response('{"success":true}', { status: 200 }))
    const segment = createProvider({ maxRetries: 0 })
    setProvider(segment)

    await expect(segment.track({ name: 'Order Completed', userId: 'u_1' })).rejects.toThrow(
      'fetch failed',
    )

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))
    expect(bodyOf(1)).toMatchObject({
      event: 'bond.failure',
      properties: {
        bond: 'analytics-segment',
        operation: 'track',
        errorName: 'SegmentNetworkError',
        detail: 'TypeError',
      },
    })
  })
})
