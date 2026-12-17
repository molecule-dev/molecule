/**
 * Tests for the fal.ai provider in queue mode: submit, status polling, result
 * fetch, queue URL trust, retries of idempotent polls, and timeout + cancel.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'

import { FalImageError } from '../errors.js'
import { createProvider } from '../provider.js'
import type { FalImageGenerationConfig } from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

const QUEUE = 'https://queue.fal.run'
const APP_ROOT = `${QUEUE}/fal-ai/flux/requests/req-1`

/**
 * Builds a JSON `Response` the way fal answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * The queue submit answer, with fal's convenience URLs.
 * @param overrides - Fields to replace.
 * @returns The submit body.
 */
const submitted = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: 'IN_QUEUE',
  request_id: 'req-1',
  response_url: APP_ROOT,
  status_url: `${APP_ROOT}/status`,
  cancel_url: `${APP_ROOT}/cancel`,
  queue_position: 0,
  ...overrides,
})

const OUTPUT = {
  images: [{ url: 'https://v3.fal.media/files/fox.jpg', content_type: 'image/jpeg' }],
  seed: 5,
  has_nsfw_concepts: [false],
  prompt: 'A fox',
}

/**
 * Lists the recorded fetch calls as `METHOD url`.
 * @returns One string per call.
 */
const calls = (): string[] =>
  mockFetch.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${String(input)}`)

/**
 * Reads the `RequestInit` of one recorded fetch call, failing when it is missing.
 * @param index - The call index.
 * @returns The init.
 */
const initOf = (index: number): RequestInit => {
  const init = mockFetch.mock.calls[index]?.[1]
  if (!init) throw new Error(`fetch call ${index} was not made with an init`)
  return init
}

/**
 * A queue-mode provider with instant polling.
 * @param config - Extra configuration.
 * @returns The provider.
 */
const queued = (config: FalImageGenerationConfig = {}): ReturnType<typeof createProvider> =>
  createProvider({ mode: 'queue', pollIntervalMs: 0, ...config })

describe('fal provider — queue mode', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv, FAL_KEY: 'id:secret' }
    delete process.env.FAL_BASE_URL
    delete process.env.FAL_IMAGE_MODEL
    bond('logger', logger)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
    unbond('logger')
  })

  it('submits, polls status until COMPLETED, then fetches the result', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'IN_PROGRESS', request_id: 'req-1' }))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED', request_id: 'req-1' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    const result = await queued().generate({ prompt: 'A fox', n: 1 })

    expect(calls()).toEqual([
      `POST ${QUEUE}/fal-ai/flux/schnell`,
      `GET ${APP_ROOT}/status`,
      `GET ${APP_ROOT}/status`,
      `GET ${APP_ROOT}`,
    ])
    expect(JSON.parse(String(initOf(0).body))).toEqual({ prompt: 'A fox', num_images: 1 })
    for (const index of [1, 2, 3]) {
      const init = initOf(index)
      const headers = new Headers(init.headers)
      expect(headers.get('authorization')).toBe('Key id:secret')
      expect(headers.get('content-type')).toBeNull()
      expect(init.body).toBeUndefined()
      expect(init.redirect).toBe('error')
    }
    expect(result).toEqual({
      images: [{ url: 'https://v3.fal.media/files/fox.jpg', mimeType: 'image/jpeg', seed: 5 }],
      model: 'fal-ai/flux/schnell',
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('builds owner/app queue URLs when fal sends none, encoding the request id', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { status: 'IN_QUEUE', request_id: 'req 1/x' }))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    await queued().imageToImage({ prompt: 'A fox', image: 'https://example.com/a.png' })

    expect(calls()).toEqual([
      `POST ${QUEUE}/fal-ai/flux/dev/image-to-image`,
      `GET ${QUEUE}/fal-ai/flux/requests/req%201%2Fx/status`,
      `GET ${QUEUE}/fal-ai/flux/requests/req%201%2Fx`,
    ])
  })

  it('keeps three segments for namespaced workflow endpoints', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED', request_id: 'req-9' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    await queued().generate({ prompt: 'A fox', model: 'workflows/acme/fox-flow/v2' })

    expect(calls()).toEqual([
      `POST ${QUEUE}/workflows/acme/fox-flow/v2`,
      `GET ${QUEUE}/workflows/acme/fox-flow/requests/req-9`,
    ])
  })

  it('never follows queue URLs that point at another origin', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          200,
          submitted({
            status_url: 'https://evil.example.com/steal/status',
            response_url: 'https://evil.example.com/steal',
            cancel_url: 'not a url',
          }),
        ),
      )
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    await queued().generate({ prompt: 'A fox' })

    expect(calls()).toEqual([
      `POST ${QUEUE}/fal-ai/flux/schnell`,
      `GET ${APP_ROOT}/status`,
      `GET ${APP_ROOT}`,
    ])
  })

  it('routes the queue through FAL_BASE_URL and trusts only URLs under it', async () => {
    process.env.FAL_BASE_URL = 'https://proxy.example.com/fal'
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          200,
          submitted({
            status_url: 'https://proxy.example.com/fal/fal-ai/flux/requests/req-1/status',
            response_url: `${APP_ROOT}`,
          }),
        ),
      )
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    await queued().generate({ prompt: 'A fox' })

    expect(calls()).toEqual([
      'POST https://proxy.example.com/fal/fal-ai/flux/schnell',
      'GET https://proxy.example.com/fal/fal-ai/flux/requests/req-1/status',
      'GET https://proxy.example.com/fal/fal-ai/flux/requests/req-1',
    ])
  })

  it('lets queueBaseUrl split the queue host from baseUrl', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED', request_id: 'req-1' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    await queued({
      baseUrl: 'https://sync.example.com',
      queueBaseUrl: 'https://queue.example.com/',
    }).generate({ prompt: 'A fox' })

    expect(calls()).toEqual([
      'POST https://queue.example.com/fal-ai/flux/schnell',
      'GET https://queue.example.com/fal-ai/flux/requests/req-1',
    ])
  })

  it('surfaces a failed request from the result fetch, with its request id', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          status: 'COMPLETED',
          error: 'Invalid input',
          error_type: 'bad_request',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(422, {
          detail: [{ loc: ['body', 'image_url'], msg: 'Field required', type: 'missing' }],
        }),
      )

    const error = await queued()
      .edit({ prompt: 'x', image: 'https://example.com/a.png' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(FalImageError)
    expect(error).toMatchObject({ status: 422, code: 'missing', requestId: 'req-1' })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'ai-image-generation-fal',
      operation: 'edit',
      error: { name: 'FalHttp422' },
      detail: 'missing',
    })
  })

  it('still fails when the status reports an error but the result answers 2xx', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          status: 'COMPLETED',
          error: 'Runner crashed',
          error_type: 'runner_disconnected',
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, {}))

    await expect(queued().generate({ prompt: 'A fox' })).rejects.toMatchObject({
      status: 502,
      code: 'runner_disconnected',
      requestId: 'req-1',
      message: 'fal request req-1 to fal-ai/flux/schnell failed: Runner crashed',
    })
  })

  it('treats a submit answer without request_id as invalid_response', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { status: 'IN_QUEUE' }))

    await expect(queued().generate({ prompt: 'A fox' })).rejects.toMatchObject({
      status: 502,
      code: 'invalid_response',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('never retries a queue submit after a 5xx', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(500, { detail: 'boom' }))

    await expect(queued().generate({ prompt: 'A fox' })).rejects.toMatchObject({ status: 500 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('retries an idempotent status poll after a 5xx', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockResolvedValueOnce(jsonResponse(503, { detail: 'busy' }, { 'Retry-After': '0' }))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    const { images } = await queued().generate({ prompt: 'A fox' })

    expect(images).toHaveLength(1)
    expect(calls()).toEqual([
      `POST ${QUEUE}/fal-ai/flux/schnell`,
      `GET ${APP_ROOT}/status`,
      `GET ${APP_ROOT}/status`,
      `GET ${APP_ROOT}`,
    ])
  })

  it('retries an idempotent poll after a network failure, with backoff', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, OUTPUT))

    const pending = queued().generate({ prompt: 'A fox' })
    await vi.advanceTimersByTimeAsync(1_000)

    await expect(pending).resolves.toMatchObject({ model: 'fal-ai/flux/schnell' })
    expect(mockFetch).toHaveBeenCalledTimes(4)
  })

  it('fails a poll with network_error once retries run out', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, submitted()))
      .mockRejectedValueOnce(new TypeError('socket hang up'))

    await expect(queued({ maxRetries: 0 }).generate({ prompt: 'A fox' })).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
      requestId: 'req-1',
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'FalNetworkError' }, detail: 'network_error' }),
    )
  })

  it('cancels a request that runs out of time and says so', async () => {
    vi.useFakeTimers()
    mockFetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse(200, submitted())
      if (init?.method === 'PUT') return jsonResponse(200, { status: 'OK' })
      return jsonResponse(200, { status: 'IN_QUEUE', queue_position: 3 })
    })

    const pending = queued({ timeoutMs: 5_000, pollIntervalMs: 1_000 }).generate({
      prompt: 'A fox',
    })
    const outcome = expect(pending).rejects.toMatchObject({
      name: 'FalImageError',
      status: 0,
      code: 'timeout',
      requestId: 'req-1',
      message:
        'fal request req-1 to fal-ai/flux/schnell did not finish within 5000 ms; cancellation was requested.',
    })
    await vi.advanceTimersByTimeAsync(6_000)
    await outcome

    expect(calls().at(-1)).toBe(`PUT ${APP_ROOT}/cancel`)
    expect(calls().filter((call) => call.startsWith('GET'))).toHaveLength(4)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'ai-image-generation-fal',
      operation: 'generate',
      error: { name: 'FalTimeout' },
      detail: 'timeout',
    })
  })

  it('says a timed-out request may still run when fal refuses the cancel', async () => {
    vi.useFakeTimers()
    mockFetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse(200, submitted())
      if (init?.method === 'PUT') return jsonResponse(400, { status: 'ALREADY_COMPLETED' })
      return jsonResponse(200, { status: 'IN_PROGRESS' })
    })

    const pending = queued({ timeoutMs: 2_000, pollIntervalMs: 500 }).generate({ prompt: 'A fox' })
    const outcome = expect(pending).rejects.toThrow(/could not be cancelled and may still run/)
    await vi.advanceTimersByTimeAsync(3_000)
    await outcome
  })

  it('logs a cancel that could not be sent', async () => {
    vi.useFakeTimers()
    mockFetch.mockImplementation(async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse(200, submitted())
      if (init?.method === 'PUT') throw new TypeError('fetch failed')
      return jsonResponse(200, { status: 'IN_QUEUE' })
    })

    const pending = queued({ timeoutMs: 1_000, pollIntervalMs: 400 }).generate({ prompt: 'A fox' })
    const outcome = expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(2_000)
    await outcome

    expect(logger.warn).toHaveBeenCalledWith('fal: could not cancel a timed-out queue request', {
      requestId: 'req-1',
      error: 'fetch failed',
    })
  })
})
