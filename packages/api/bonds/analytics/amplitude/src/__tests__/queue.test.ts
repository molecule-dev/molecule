import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createAmplitudeQueue, rejectedEventIndexes } from '../queue.js'
import type { AmplitudeEvent } from '../types.js'

const mockFetch = vi.fn<typeof fetch>()
const KEY = 'amp-key-0123456789'

const ok = (): Response =>
  new Response(
    JSON.stringify({ code: 200, events_ingested: 1, payload_size_bytes: 1, server_upload_time: 1 }),
  )
const status = (code: number, body: unknown = { code, error: 'nope' }): Response =>
  new Response(JSON.stringify(body), { status: code })

/** Answers each fetch with the next scripted response (or error), then 200s. */
const script = (responses: Array<Response | Error>): void => {
  mockFetch.mockImplementation(async () => {
    const next = responses.shift()
    if (next instanceof Error) throw next
    return next ?? ok()
  })
}

const urls = (): string[] => mockFetch.mock.calls.map(([url]) => String(url))

/** Events in the nth upload request. */
const uploaded = (n: number): AmplitudeEvent[] => {
  const [, init] = mockFetch.mock.calls[n]
  return (JSON.parse(String(init?.body)) as { events: AmplitudeEvent[] }).events
}

const event = (i: number, extra: Partial<AmplitudeEvent> = {}): AmplitudeEvent => ({
  event_type: `e${i}`,
  user_id: 'user_1',
  insert_id: `i-${i}`,
  ...extra,
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('AMPLITUDE_API_KEY', KEY)
  vi.stubEnv('AMPLITUDE_BASE_URL', '')
  script([])
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('createAmplitudeQueue', () => {
  it('sends nothing until flushed, then one batch per endpoint, identify first', async () => {
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000 })
    queue.enqueueEvent(event(1))
    queue.enqueueGroupIdentification({
      group_type: 'company',
      group_value: 'acme',
      group_properties: { $set: { seats: 3 } },
    })
    queue.enqueueIdentification({ user_id: 'user_1', user_properties: { $set: { plan: 'pro' } } })
    queue.enqueueEvent(event(2))
    expect(mockFetch).not.toHaveBeenCalled()
    expect(queue.stats()).toEqual({ queued: 4, sent: 0, dropped: 0, pending: 4 })

    await queue.flush()

    expect(urls()).toEqual([
      'https://api2.amplitude.com/identify',
      'https://api2.amplitude.com/2/httpapi',
      'https://api2.amplitude.com/groupidentify',
    ])
    expect(uploaded(1).map((e) => e.event_type)).toEqual(['e1', 'e2'])
    expect(queue.stats()).toEqual({ queued: 4, sent: 4, dropped: 0, pending: 0 })
    await queue.shutdown()
  })

  it('flushes on the interval without the caller waiting', async () => {
    vi.useFakeTimers()
    const queue = createAmplitudeQueue({ flushIntervalMs: 2_000 })
    queue.enqueueEvent(event(1))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(mockFetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await queue.shutdown()
  })

  it('flushes at once when a batch fills, and splits by the event cap', async () => {
    const queue = createAmplitudeQueue({ maxBatchEvents: 3, flushIntervalMs: 60_000 })
    for (let i = 0; i < 7; i++) queue.enqueueEvent(event(i))
    await queue.flush()
    expect(mockFetch.mock.calls.map((_c, n) => uploaded(n).length)).toEqual([3, 3, 1])
    await queue.shutdown()
  })

  it('falls back to defaults for non-finite settings instead of stalling the drain', async () => {
    const queue = createAmplitudeQueue({
      maxBatchEvents: Number.NaN,
      maxRetries: Number.NaN,
      maxQueueEvents: Number.NaN,
      flushIntervalMs: Number.POSITIVE_INFINITY,
    })
    for (let i = 0; i < 3; i++) queue.enqueueEvent(event(i))
    await queue.flush()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(uploaded(0)).toHaveLength(3)
    expect(queue.stats()).toMatchObject({ queued: 3, sent: 3, dropped: 0 })
    await queue.shutdown()
  })

  it('caps the exponential backoff at 60 s', async () => {
    vi.useFakeTimers()
    script([status(500), ok()])
    const queue = createAmplitudeQueue({ retryBaseMs: 10_000_000, flushIntervalMs: 60_000 })
    queue.enqueueEvent(event(1))
    const done = queue.flush()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await queue.shutdown()
  })

  it('keeps each request under the byte cap and drops a single oversized event', async () => {
    const warn = vi.fn()
    const queue = createAmplitudeQueue({ maxBatchBytes: 4_096, flushIntervalMs: 60_000, warn })
    queue.enqueueEvent(event(0, { event_properties: { big: 'x'.repeat(5_000) } }))
    for (let i = 1; i <= 4; i++)
      queue.enqueueEvent(event(i, { event_properties: { pad: 'y'.repeat(1_000) } }))
    await queue.flush()
    for (const [, init] of mockFetch.mock.calls) {
      expect(Buffer.byteLength(String(init?.body))).toBeLessThanOrEqual(4_096)
    }
    expect(mockFetch.mock.calls.reduce((n, _c, i) => n + uploaded(i).length, 0)).toBe(4)
    expect(queue.stats()).toMatchObject({ dropped: 1, sent: 4 })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('larger than'), undefined)
    await queue.shutdown()
  })

  it('queues a JSON copy: later changes to the caller object are not sent', async () => {
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000 })
    const properties: Record<string, unknown> = { step: 1 }
    queue.enqueueEvent(event(1, { event_properties: properties }))
    properties.step = 2
    await queue.flush()
    expect(uploaded(0)[0].event_properties).toEqual({ step: 1 })
    await queue.shutdown()
  })

  it('drops an unserializable item and a full queue without throwing', () => {
    const warn = vi.fn()
    const queue = createAmplitudeQueue({ maxQueueEvents: 2, flushIntervalMs: 60_000, warn })
    const evil = {
      toJSON(): never {
        throw new Error('boom')
      },
    }
    expect(() => queue.enqueueEvent(event(0, { event_properties: { evil } }))).not.toThrow()
    queue.enqueueEvent(event(1))
    queue.enqueueEvent(event(2))
    queue.enqueueEvent(event(3))
    expect(queue.stats()).toEqual({ queued: 2, sent: 0, dropped: 2, pending: 2 })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be serialized'), undefined)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('queue full (2 items)'), undefined)
  })

  it('drops a new item when the queue is full by bytes', () => {
    const queue = createAmplitudeQueue({
      maxBatchBytes: 4_096,
      maxQueueBytes: 4_096,
      flushIntervalMs: 60_000,
      warn: () => {},
    })
    queue.enqueueEvent(event(1, { event_properties: { pad: 'x'.repeat(2_000) } }))
    queue.enqueueEvent(event(2, { event_properties: { pad: 'x'.repeat(2_000) } }))
    expect(queue.stats()).toMatchObject({ queued: 1, dropped: 1, pending: 1 })
  })

  it('retries network errors and 5xx with backoff, then succeeds', async () => {
    script([new TypeError('fetch failed'), status(503), ok()])
    const queue = createAmplitudeQueue({ retryBaseMs: 1, flushIntervalMs: 60_000 })
    queue.enqueueEvent(event(1))
    await queue.flush()
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(uploaded(2)[0].insert_id).toBe('i-1')
    expect(queue.stats()).toMatchObject({ sent: 1, dropped: 0 })
    expect(trackBondFailure).toHaveBeenCalledTimes(2)
    await queue.shutdown()
  })

  it('honors Retry-After on a 429 instead of the backoff', async () => {
    vi.useFakeTimers()
    script([new Response('{"code":429}', { status: 429, headers: { 'retry-after': '2' } }), ok()])
    const queue = createAmplitudeQueue({ retryBaseMs: 1, flushIntervalMs: 60_000 })
    queue.enqueueEvent(event(1))
    const done = queue.flush()
    await vi.advanceTimersByTimeAsync(1_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(queue.stats()).toMatchObject({ sent: 1, dropped: 0 })
    await queue.shutdown()
  })

  it('drops a batch after its retries and stops the pass until the next flush', async () => {
    const warn = vi.fn()
    script([status(500), status(500), status(500)])
    // Two events that only fit one per request (byte cap), so the pass has a second batch.
    const queue = createAmplitudeQueue({
      maxRetries: 2,
      retryBaseMs: 1,
      maxBatchBytes: 4_096,
      flushIntervalMs: 60_000,
      warn,
    })
    queue.enqueueEvent(event(1, { event_properties: { pad: 'x'.repeat(2_000) } }))
    queue.enqueueEvent(event(2, { event_properties: { pad: 'x'.repeat(2_000) } }))
    await queue.flush()
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(queue.stats()).toMatchObject({ sent: 0, dropped: 1, pending: 1 })
    expect(warn).toHaveBeenCalledWith('Amplitude: dropped 1 event(s) after 2 retries', undefined)
    await queue.flush()
    expect(queue.stats()).toMatchObject({ sent: 1, dropped: 1, pending: 0 })
    await queue.shutdown()
  })

  it('drops a batch Amplitude refuses with a 4xx, without retrying, and warns with its error', async () => {
    const warn = vi.fn()
    script([status(400, { code: 400, error: `Invalid API key: ${KEY}`, missing_field: 'api_key' })])
    const queue = createAmplitudeQueue({ retryBaseMs: 1, flushIntervalMs: 60_000, warn })
    queue.enqueueEvent(event(1))
    queue.enqueueEvent(event(2))
    queue.enqueueIdentification({ user_id: 'user_1' })
    await queue.flush()
    // identify (refused) → events still go: one bad batch does not stall the rest
    expect(urls()).toEqual([
      'https://api2.amplitude.com/identify',
      'https://api2.amplitude.com/2/httpapi',
    ])
    expect(queue.stats()).toMatchObject({ sent: 2, dropped: 1 })
    expect(warn).toHaveBeenCalledWith('Amplitude: Amplitude refused 1 identification(s) (400)', {
      status: 400,
      error: 'Invalid API key: [redacted]',
      fields: ['api_key'],
    })
    await queue.shutdown()
  })

  it('a 400 upload that names its bad events drops only those and resends the rest', async () => {
    const warn = vi.fn()
    script([
      status(400, {
        code: 400,
        error: 'Request has invalid fields',
        events_with_invalid_id_lengths: { user_id: [1] },
        events_with_invalid_fields: { time: [3] },
      }),
      ok(),
    ])
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000, warn })
    for (let i = 0; i < 4; i++) queue.enqueueEvent(event(i))
    await queue.flush()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(uploaded(1).map((e) => e.insert_id)).toEqual(['i-0', 'i-2'])
    expect(queue.stats()).toMatchObject({ sent: 2, dropped: 2, pending: 0 })
    expect(warn).toHaveBeenCalledWith(
      'Amplitude: Amplitude rejected 2 of 4 events; sending the rest again',
      expect.objectContaining({
        status: 400,
        fields: ['time', 'user_id'],
        hint: expect.stringContaining('pass minIdLength'),
      }),
    )
    await queue.shutdown()
  })

  it('a 400 that rejects every event drops the batch', async () => {
    script([status(400, { code: 400, events_with_missing_fields: { event_type: [0, 1] } })])
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000, warn: () => {} })
    queue.enqueueEvent(event(0))
    queue.enqueueEvent(event(1))
    await queue.flush()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(queue.stats()).toMatchObject({ sent: 0, dropped: 2 })
  })

  it('a 413 splits the batch in half and sends each half', async () => {
    script([status(413), ok(), ok()])
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000 })
    for (let i = 0; i < 5; i++) queue.enqueueEvent(event(i))
    await queue.flush()
    expect(mockFetch.mock.calls.map((_c, n) => uploaded(n).length)).toEqual([5, 3, 2])
    expect(queue.stats()).toMatchObject({ sent: 5, dropped: 0 })
    await queue.shutdown()
  })

  it('sends minIdLength with uploads and the apiKey / baseUrl options instead of env', async () => {
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    const queue = createAmplitudeQueue({
      apiKey: 'opt-key',
      baseUrl: 'https://api.eu.amplitude.com',
      minIdLength: 1,
      flushIntervalMs: 60_000,
    })
    queue.enqueueEvent(event(1, { user_id: '42' }))
    await queue.flush()
    const [url, init] = mockFetch.mock.calls[0]
    expect(String(url)).toBe('https://api.eu.amplitude.com/2/httpapi')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      api_key: 'opt-key',
      options: { min_id_length: 1 },
    })
    await queue.shutdown()
  })

  it('drops a batch with a warning when the key was removed after queueing', async () => {
    const warn = vi.fn()
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000, warn })
    queue.enqueueEvent(event(1))
    vi.stubEnv('AMPLITUDE_API_KEY', '')
    await queue.flush()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(queue.stats()).toMatchObject({ dropped: 1, pending: 0 })
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dropped 1 event(s): AMPLITUDE_API_KEY is not set'),
      undefined,
    )
  })

  it('a flush called while a pass runs also sends what was queued after that pass began', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockFetch.mockImplementation(async () => {
      await gate
      return ok()
    })
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000 })
    queue.enqueueEvent(event(1))
    const first = queue.flush()
    // The pass is past the (empty) identify lane once the upload request is out.
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    queue.enqueueIdentification({ user_id: 'user_1' })
    const second = queue.flush()
    release()
    await Promise.all([first, second])
    expect(urls()).toEqual([
      'https://api2.amplitude.com/2/httpapi',
      'https://api2.amplitude.com/identify',
    ])
    expect(queue.stats()).toMatchObject({ sent: 2, pending: 0 })
    await queue.shutdown()
  })

  it('shutdown tries each remaining batch once, counts the rest and warns with the pending count', async () => {
    const warn = vi.fn()
    script([status(503), ok()])
    const queue = createAmplitudeQueue({
      maxBatchEvents: 2,
      flushIntervalMs: 60_000,
      retryBaseMs: 1,
      warn,
    })
    queue.enqueueEvent(event(1))
    await queue.shutdown()
    // One batch, one attempt (no retries at shutdown): the 503 drops it.
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(queue.stats()).toMatchObject({ sent: 0, dropped: 1, pending: 0 })
    expect(warn).toHaveBeenCalledWith(
      'Amplitude: shutdown: 1 of 1 pending item(s) could not be sent',
      {
        lost: 1,
        pending: 1,
        deadlineMs: 5_000,
      },
    )
  })

  it('shutdown stops at its deadline, even mid-request, and drops items queued afterwards', async () => {
    vi.useFakeTimers()
    const warn = vi.fn()
    mockFetch.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const queue = createAmplitudeQueue({ flushIntervalMs: 60_000, warn })
    queue.enqueueEvent(event(1))
    queue.enqueueEvent(event(2))
    let resolved = false
    const done = queue.shutdown({ deadlineMs: 300 }).then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(299)
    expect(resolved).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(resolved).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      'Amplitude: shutdown: budget of 300 ms exhausted; 2 of 2 pending item(s) could not be sent',
      { lost: 2, pending: 2, deadlineMs: 300 },
    )
    expect(trackBondFailure).not.toHaveBeenCalled()
    queue.enqueueEvent(event(3))
    expect(queue.stats()).toEqual({ queued: 2, sent: 0, dropped: 3, pending: 0 })
  })
})

describe('rejectedEventIndexes', () => {
  it('collects indexes from every per-event list, ignoring ones outside the batch', () => {
    expect(
      [
        ...rejectedEventIndexes(
          {
            events_with_invalid_fields: { time: [0, 9] },
            events_with_missing_fields: { event_type: [1] },
            events_with_invalid_id_lengths: { device_id: [1, 2] },
            silenced_events: [3, -1],
          },
          4,
        ),
      ].sort(),
    ).toEqual([0, 1, 2, 3])
    expect(rejectedEventIndexes(undefined, 4).size).toBe(0)
  })
})
