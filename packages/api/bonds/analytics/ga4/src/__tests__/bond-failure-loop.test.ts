/**
 * With GA4 as the bonded analytics provider, the real `trackBondFailure`
 * sends this bond's `bond.failure` report back through GA4 itself. A failed
 * request that carries only those reports must not queue another report, or
 * an unreachable Google would feed the queue forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetBondFailureThrottleForTests, setProvider } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'

import { createProvider } from '../provider.js'
import { Ga4ApiError } from '../transport.js'
import type { Ga4CollectRequest } from '../types.js'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GA4_MEASUREMENT_ID', 'G-TEST123')
  vi.stubEnv('GA4_API_SECRET', 'test-secret')
  vi.stubEnv('GA4_BASE_URL', undefined)
  fetchMock.mockImplementation(() => Promise.resolve(new Response('', { status: 503 })))
  resetBondFailureThrottleForTests()
})

afterEach(() => {
  unbond('analytics')
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  fetchMock.mockReset()
  resetBondFailureThrottleForTests()
})

describe('bond.failure reports through GA4 itself', () => {
  it('reports a failed request once, and never reports the failed report', async () => {
    const ga4 = createProvider({ warn: vi.fn() })
    setProvider(ga4)

    await ga4.track({ name: 'order.placed', userId: 'u' })
    await expect(ga4.flush()).rejects.toBeInstanceOf(Ga4ApiError)
    // trackBondFailure queued its report through the bonded provider: GA4.
    expect(ga4.stats()).toMatchObject({ queued: 2, failed: 1, pending: 1 })

    // The throttle is cleared so only the self-report guard can stop a new report.
    resetBondFailureThrottleForTests()
    await expect(ga4.flush()).rejects.toBeInstanceOf(Ga4ApiError)
    const report = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Ga4CollectRequest
    expect(report.events?.map(({ name, params }) => ({ name, bond: params?.bond }))).toEqual([
      { name: 'bond_failure', bond: 'analytics-ga4' },
    ])
    expect(report.events?.[0].params).toMatchObject({ operation: 'send', errorName: 'Ga4Http503' })
    expect(ga4.stats()).toMatchObject({ queued: 2, failed: 2, pending: 0 })

    await ga4.shutdown()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
