/**
 * The bond bonded as the analytics provider also receives its own
 * `bond.failure` telemetry (through the real `@molecule/api-analytics`
 * core). Those events carry no user, so they must still reach Amplitude
 * (under the shared server device id) once it answers again, and they must
 * never carry Amplitude's error text, which can echo the API key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetBondFailureThrottleForTests, setProvider } from '@molecule/api-analytics'

import { AMPLITUDE_DEFAULT_SERVER_DEVICE_ID, createProvider } from '../provider.js'
import type { AmplitudeEvent } from '../types.js'

const mockFetch = vi.fn<typeof fetch>()
const KEY = 'amp-key-0123456789'

beforeEach(() => {
  vi.resetAllMocks()
  resetBondFailureThrottleForTests()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('AMPLITUDE_API_KEY', KEY)
  vi.stubEnv('AMPLITUDE_BASE_URL', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('bond.failure through the real analytics core', () => {
  it('a failed upload queues one bond.failure event that is sent once Amplitude recovers', async () => {
    const responses = [
      new Response(JSON.stringify({ code: 500, error: `Internal error for key ${KEY}` }), {
        status: 500,
      }),
    ]
    mockFetch.mockImplementation(
      async () =>
        responses.shift() ??
        new Response(
          JSON.stringify({
            code: 200,
            events_ingested: 1,
            payload_size_bytes: 1,
            server_upload_time: 1,
          }),
        ),
    )
    const amplitude = createProvider({ maxRetries: 0, flushIntervalMs: 60_000, warn: () => {} })
    setProvider(amplitude)

    await amplitude.track({ name: 'checkout.completed', userId: 'user_1' })
    await amplitude.flush()
    // The order event was dropped (no retries); the failure event took its place.
    expect(amplitude.stats()).toMatchObject({ queued: 2, sent: 0, dropped: 1, pending: 1 })

    await amplitude.flush()
    const [, init] = mockFetch.mock.calls[1]
    const body = String(init?.body)
    const [failure] = (JSON.parse(body) as { events: AmplitudeEvent[] }).events
    expect(failure).toMatchObject({
      event_type: 'bond.failure',
      device_id: AMPLITUDE_DEFAULT_SERVER_DEVICE_ID,
      event_properties: {
        bond: 'analytics-amplitude',
        operation: 'upload',
        errorName: 'AmplitudeHttp500',
      },
    })
    expect(failure).not.toHaveProperty('user_id')
    expect(JSON.stringify(failure.event_properties)).not.toContain(KEY)
    expect(amplitude.stats()).toMatchObject({ sent: 1, pending: 0 })
    await amplitude.shutdown()
  })
})
