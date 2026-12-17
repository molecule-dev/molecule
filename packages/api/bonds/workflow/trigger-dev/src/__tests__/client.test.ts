/**
 * Tests for the Trigger.dev REST client (trigger, batch trigger, retrieve, cancel).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  batchTriggerTasks,
  cancelRun,
  getRun,
  isFinishedRunStatus,
  TriggerDevApiError,
  TriggerDevNetworkError,
  triggerTask,
  triggerTasks,
} from '../client.js'
import { TRIGGER_DEV_DEFAULT_API_URL } from '../config.js'
import { workflowTriggerDevSecretDefinitions } from '../secrets.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * Builds a JSON `Response` the way Trigger.dev answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Reads one request the client made.
 * @param index - Which fetch call to read.
 * @returns The URL, init, headers and parsed JSON body (`undefined` when there was none).
 */
const requestAt = (index = 0) => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body:
      init?.body === undefined
        ? undefined
        : (JSON.parse(String(init.body)) as Record<string, unknown>),
  }
}

/** A complete retrieve-run body. */
const runBody = {
  id: 'run_abc',
  status: 'COMPLETED',
  taskIdentifier: 'ship-order',
  version: 20240523.1,
  idempotencyKey: 'key-1',
  createdAt: '2026-12-17T10:00:00.000Z',
  updatedAt: '2026-12-17T10:00:05.000Z',
  startedAt: '2026-12-17T10:00:01.000Z',
  finishedAt: '2026-12-17T10:00:05.000Z',
  isTest: false,
  tags: ['instance:inst_1', 42],
  metadata: { progress: 1 },
  payload: { orderId: '123' },
  output: { shipped: true },
  attemptCount: 1,
  attempts: [],
  costInCents: 0.0029,
  durationMs: 491,
  batchId: 'batch_1',
}

describe('Trigger.dev client', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv, TRIGGER_SECRET_KEY: 'tr_dev_test_key' }
    delete process.env.TRIGGER_API_URL
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('triggerTask', () => {
    it('POSTs the payload to the task trigger endpoint with bearer auth and an idempotency key', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_1' }))

      const result = await triggerTask('send-email', { to: 'a@example.com' })

      expect(result).toEqual({ runId: 'run_1', taskId: 'send-email' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v1/tasks/send-email/trigger')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe('Bearer tr_dev_test_key')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(body).toEqual({
        payload: { to: 'a@example.com' },
        options: { idempotencyKey: expect.stringMatching(UUID) },
      })
    })

    it('maps every run option to the wire shape and keeps a caller idempotency key', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_2' }))

      await triggerTask(
        'send-email',
        { to: 'a@example.com' },
        {
          queue: 'emails',
          concurrencyKey: 'user_1',
          idempotencyKey: 'welcome-user_1',
          ttl: '1h',
          delay: new Date('2027-01-01T00:00:00.000Z'),
          tags: ['user_1'],
          machine: 'small-2x',
        },
      )

      expect(requestAt().body).toEqual({
        payload: { to: 'a@example.com' },
        options: {
          queue: { name: 'emails' },
          concurrencyKey: 'user_1',
          idempotencyKey: 'welcome-user_1',
          ttl: '1h',
          delay: '2027-01-01T00:00:00.000Z',
          tags: ['user_1'],
          machine: 'small-2x',
        },
      })
    })

    it('omits an undefined payload and sends a string delay unchanged', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_3' }))

      await triggerTask('nightly', undefined, { delay: '15m', ttl: 60 })

      expect(requestAt().body).toEqual({
        options: { idempotencyKey: expect.stringMatching(UUID), delay: '15m', ttl: 60 },
      })
    })

    it('percent-encodes a task identifier containing a slash', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_4' }))

      await triggerTask('types/zod', {})

      expect(requestAt().url).toBe('https://api.trigger.dev/api/v1/tasks/types%2Fzod/trigger')
    })

    it('uses TRIGGER_API_URL (an origin) read at call time, without a trailing slash', async () => {
      process.env.TRIGGER_API_URL = 'https://trigger.example.com/'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_5' }))

      await triggerTask('send-email', {})

      expect(requestAt().url).toBe('https://trigger.example.com/api/v1/tasks/send-email/trigger')
      expect(TRIGGER_DEV_DEFAULT_API_URL).toBe('https://api.trigger.dev')
    })

    it('throws the tagged config error naming TRIGGER_SECRET_KEY before any request', async () => {
      delete process.env.TRIGGER_SECRET_KEY

      const error = await triggerTask('send-email', {}).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('TRIGGER_SECRET_KEY is not set')
      // The registered definition supplies the setup URL.
      expect((error as Error).message).toContain('https://cloud.trigger.dev/_/apikeys')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats a whitespace-only TRIGGER_SECRET_KEY as missing', async () => {
      process.env.TRIGGER_SECRET_KEY = '   '

      await expect(triggerTask('send-email', {})).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an empty task identifier and over-limit tags before any request', async () => {
      await expect(triggerTask('  ', {})).rejects.toThrow(TypeError)
      await expect(
        triggerTask('t', {}, { tags: Array.from({ length: 11 }, (_, i) => `tag_${i}`) }),
      ).rejects.toThrow('at most 10 tags')
      await expect(triggerTask('t', {}, { tags: ['x'.repeat(128)] })).rejects.toThrow(
        '1 to 127 characters',
      )
      await expect(triggerTask('t', {}, { tags: [''] })).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws TriggerDevApiError on a 404, without retrying, and reports it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Task not found' }))

      const error = await triggerTask('missing-task', {}).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(TriggerDevApiError)
      const apiError = error as TriggerDevApiError
      expect(apiError.name).toBe('TriggerDevApiError')
      expect(apiError.status).toBe(404)
      expect(apiError.code).toBe('not_found')
      expect(apiError.body).toEqual({ error: 'Task not found', code: undefined })
      expect(apiError.message).toBe('Trigger.dev API error 404 (not_found): Task not found')
      // Deliberately untagged so the API middleware answers 500.
      expect(apiError).not.toHaveProperty('statusCode')
      expect(apiError).not.toHaveProperty('errorKey')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevHttp404' },
      })
    })

    it('prefers a code from the error body and falls back to the raw text for non-JSON bodies', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { error: 'Bad payload', code: 'invalid_payload' }),
      )
      await expect(triggerTask('t', {})).rejects.toMatchObject({
        status: 400,
        code: 'invalid_payload',
      })

      mockFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      await expect(triggerTask('t', {})).rejects.toThrow(
        'Trigger.dev API error 401 (unauthorized): Unauthorized',
      )

      mockFetch.mockResolvedValueOnce(new Response('', { status: 403 }))
      await expect(triggerTask('t', {})).rejects.toThrow('(forbidden): no response body')
    })

    it('retries a 5xx with the same idempotency key and succeeds without reporting', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(jsonResponse(500, { error: 'Internal error' }))
        .mockResolvedValueOnce(jsonResponse(200, { id: 'run_retry' }))

      const pending = triggerTask('send-email', { n: 1 })
      await vi.runAllTimersAsync()

      await expect(pending).resolves.toEqual({ runId: 'run_retry', taskId: 'send-email' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      const firstKey = (requestAt(0).body?.options as Record<string, unknown>).idempotencyKey
      const secondKey = (requestAt(1).body?.options as Record<string, unknown>).idempotencyKey
      expect(firstKey).toEqual(expect.stringMatching(UUID))
      expect(secondKey).toBe(firstKey)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('gives up after 3 attempts on a persistent 5xx and reports once', async () => {
      vi.useFakeTimers()
      mockFetch.mockImplementation(async () => jsonResponse(503, { error: 'Unavailable' }))

      const pending = triggerTask('send-email', {})
      const assertion = expect(pending).rejects.toMatchObject({ status: 503, code: 'server_error' })
      await vi.runAllTimersAsync()
      await assertion

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevHttp503' },
      })
    })

    it('waits for Retry-After on a 429 before the next attempt', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { error: 'Rate limited' }, { 'Retry-After': '2' }))
        .mockResolvedValueOnce(jsonResponse(200, { id: 'run_6' }))

      const pending = triggerTask('send-email', {})
      await vi.advanceTimersByTimeAsync(1_999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)

      await expect(pending).resolves.toEqual({ runId: 'run_6', taskId: 'send-email' })
    })

    it('throws TriggerDevNetworkError after retrying a network failure, and reports it', async () => {
      vi.useFakeTimers()
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)

      const pending = triggerTask('send-email', {})
      const assertion = expect(pending).rejects.toBeInstanceOf(TriggerDevNetworkError)
      await vi.runAllTimersAsync()
      await assertion

      const error = (await pending.catch((caught: unknown) => caught)) as TriggerDevNetworkError
      expect(error.timedOut).toBe(false)
      expect(error.operation).toBe('triggerTask')
      expect(error.cause).toBe(cause)
      expect(error.message).toContain('fetch failed')
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevNetworkError' },
      })
    })

    it('reports a timeout as TriggerDevTimeout', async () => {
      vi.useFakeTimers()
      mockFetch.mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      )

      const pending = triggerTask('send-email', {})
      const assertion = expect(pending).rejects.toMatchObject({ timedOut: true })
      await vi.runAllTimersAsync()
      await assertion

      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevTimeout' },
      })
    })

    it('treats a 2xx without a run id as an invalid response', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }))

      await expect(triggerTask('send-email', {})).rejects.toMatchObject({
        name: 'TriggerDevApiError',
        status: 200,
        code: 'invalid_response',
      })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevInvalidResponse' },
      })
    })
  })

  describe('batchTriggerTasks', () => {
    it('POSTs every item to the batch endpoint and maps the documented response', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { batchId: 'batch_1', runs: ['run_a', 'run_b'] }),
      )

      const result = await batchTriggerTasks([
        { taskId: 'send-email', payload: { to: 'a@example.com' } },
        { taskId: 'audit', payload: { n: 1 }, context: { by: 'test' }, options: { queue: 'low' } },
      ])

      expect(result).toEqual({
        batchId: 'batch_1',
        runs: [
          { runId: 'run_a', taskId: 'send-email' },
          { runId: 'run_b', taskId: 'audit' },
        ],
      })
      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v1/tasks/batch')
      expect(init?.method).toBe('POST')
      expect(headers.get('authorization')).toBe('Bearer tr_dev_test_key')
      expect(body).toEqual({
        items: [
          {
            task: 'send-email',
            payload: { to: 'a@example.com' },
            options: { idempotencyKey: expect.stringMatching(UUID) },
          },
          {
            task: 'audit',
            payload: { n: 1 },
            context: { by: 'test' },
            options: { idempotencyKey: expect.stringMatching(UUID), queue: { name: 'low' } },
          },
        ],
      })
    })

    it('accepts the newer { id, runs: [{ id, taskIdentifier }] } response', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          id: 'batch_2',
          runs: [
            { id: 'run_x', taskIdentifier: 'send-email', isCached: false },
            { id: 'run_y', isCached: true },
          ],
        }),
      )

      await expect(
        batchTriggerTasks([{ taskId: 'send-email' }, { taskId: 'audit' }]),
      ).resolves.toEqual({
        batchId: 'batch_2',
        runs: [
          { runId: 'run_x', taskId: 'send-email' },
          { runId: 'run_y', taskId: 'audit' },
        ],
      })
    })

    it('rejects an empty batch before any request', async () => {
      await expect(batchTriggerTasks([])).rejects.toThrow('at least one task request')
      await expect(batchTriggerTasks([{ taskId: '' }])).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats a response without one run per item as invalid', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { batchId: 'batch_3', runs: ['run_a'] }))
      await expect(batchTriggerTasks([{ taskId: 'a' }, { taskId: 'b' }])).rejects.toMatchObject({
        code: 'invalid_response',
      })

      mockFetch.mockResolvedValueOnce(jsonResponse(200, { batchId: 'batch_4', runs: ['run_a', 7] }))
      await expect(batchTriggerTasks([{ taskId: 'a' }, { taskId: 'b' }])).rejects.toThrow(
        'run 1 has no run id',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'workflow-trigger-dev',
        operation: 'batchTriggerTasks',
        error: { name: 'TriggerDevInvalidResponse' },
      })
    })

    it('reports a vendor error under the batchTriggerTasks operation', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { error: 'Too many items' }))

      await expect(batchTriggerTasks([{ taskId: 'a' }, { taskId: 'b' }])).rejects.toMatchObject({
        status: 400,
        code: 'bad_request',
      })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'batchTriggerTasks',
        error: { name: 'TriggerDevHttp400' },
      })
    })
  })

  describe('triggerTasks', () => {
    it('sends nothing for an empty list', async () => {
      await expect(triggerTasks([])).resolves.toEqual({ batchId: null, runs: [] })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses the single trigger endpoint for one request', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_1' }))

      await expect(
        triggerTasks([
          { taskId: 'send-email', payload: { a: 1 }, options: { idempotencyKey: 'k1' } },
        ]),
      ).resolves.toEqual({ batchId: null, runs: [{ runId: 'run_1', taskId: 'send-email' }] })
      expect(requestAt().url).toBe('https://api.trigger.dev/api/v1/tasks/send-email/trigger')
      expect(requestAt().body).toEqual({ payload: { a: 1 }, options: { idempotencyKey: 'k1' } })
    })

    it('uses the batch endpoint for two or more requests', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { batchId: 'batch_9', runs: ['r1', 'r2'] }))

      await expect(triggerTasks([{ taskId: 'a' }, { taskId: 'b' }])).resolves.toEqual({
        batchId: 'batch_9',
        runs: [
          { runId: 'r1', taskId: 'a' },
          { runId: 'r2', taskId: 'b' },
        ],
      })
      expect(requestAt().url).toBe('https://api.trigger.dev/api/v1/tasks/batch')
    })
  })

  describe('getRun', () => {
    it('GETs the v3 run endpoint and normalizes the run', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, runBody))

      const run = await getRun('run_abc')

      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v3/runs/run_abc')
      expect(init?.method).toBe('GET')
      expect(body).toBeUndefined()
      expect(headers.get('content-type')).toBeNull()
      expect(headers.get('authorization')).toBe('Bearer tr_dev_test_key')
      expect(run).toEqual({
        id: 'run_abc',
        status: 'COMPLETED',
        rawStatus: 'COMPLETED',
        isFinished: true,
        taskIdentifier: 'ship-order',
        createdAt: '2026-12-17T10:00:00.000Z',
        updatedAt: '2026-12-17T10:00:05.000Z',
        startedAt: '2026-12-17T10:00:01.000Z',
        finishedAt: '2026-12-17T10:00:05.000Z',
        idempotencyKey: 'key-1',
        version: '20240523.1',
        isTest: false,
        tags: ['instance:inst_1'],
        metadata: { progress: 1 },
        payload: { orderId: '123' },
        output: { shipped: true },
        attemptCount: 1,
        batchId: 'batch_1',
        costInCents: 0.0029,
        durationMs: 491,
      })
    })

    it('carries the error of a failed run and maps an unknown status to UNKNOWN', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          ...runBody,
          status: 'FAILED',
          error: { message: 'boom', name: 'Error', stackTrace: 'Error: boom' },
        }),
      )
      await expect(getRun('run_abc')).resolves.toMatchObject({
        status: 'FAILED',
        isFinished: true,
        error: { message: 'boom', name: 'Error', stackTrace: 'Error: boom' },
      })

      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ...runBody, status: 'SOMETHING_NEW' }))
      await expect(getRun('run_abc')).resolves.toMatchObject({
        status: 'UNKNOWN',
        rawStatus: 'SOMETHING_NEW',
        isFinished: false,
      })
    })

    it('resolves null for the Trigger.dev JSON 404, without retrying or reporting', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Run not found' }))

      await expect(getRun('run_gone')).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws on a 404 that is not the Trigger.dev JSON error (wrong TRIGGER_API_URL)', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Not Found</html>', { status: 404 }))

      await expect(getRun('run_abc')).rejects.toMatchObject({ status: 404, code: 'not_found' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'getRun',
        error: { name: 'TriggerDevHttp404' },
      })
    })

    it('treats a body that is not a run as invalid', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_abc' }))
      await expect(getRun('run_abc')).rejects.toMatchObject({ code: 'invalid_response' })

      mockFetch.mockResolvedValueOnce(jsonResponse(200, ['not', 'a', 'run']))
      await expect(getRun('run_abc')).rejects.toThrow('response is not a run')
    })

    it('percent-encodes the run id and rejects an empty one', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, runBody))
      await getRun('run/1')
      expect(requestAt().url).toBe('https://api.trigger.dev/api/v3/runs/run%2F1')

      await expect(getRun('')).rejects.toThrow(TypeError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('requires TRIGGER_SECRET_KEY', async () => {
      delete process.env.TRIGGER_SECRET_KEY

      await expect(getRun('run_abc')).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('cancelRun', () => {
    it('POSTs to the v2 cancel endpoint without a body', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_abc' }))

      await expect(cancelRun('run_abc')).resolves.toEqual({ runId: 'run_abc' })
      const { url, init, body, headers } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v2/runs/run_abc/cancel')
      expect(init?.method).toBe('POST')
      expect(body).toBeUndefined()
      expect(headers.get('authorization')).toBe('Bearer tr_dev_test_key')
    })

    it('falls back to the requested id when the body has none', async () => {
      mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }))

      await expect(cancelRun('run_abc')).resolves.toEqual({ runId: 'run_abc' })
    })

    it('throws and reports a 404 for an unknown run', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Run not found' }))

      await expect(cancelRun('run_nope')).rejects.toBeInstanceOf(TriggerDevApiError)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'cancelRun',
        error: { name: 'TriggerDevHttp404' },
      })
    })

    it('rejects an empty run id', async () => {
      await expect(cancelRun(' ')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('isFinishedRunStatus', () => {
    it.each([
      ['COMPLETED', true],
      ['CANCELED', true],
      ['FAILED', true],
      ['CRASHED', true],
      ['INTERRUPTED', true],
      ['SYSTEM_FAILURE', true],
      ['EXPIRED', true],
      ['TIMED_OUT', true],
      ['QUEUED', false],
      ['EXECUTING', false],
      ['WAITING', false],
      ['DELAYED', false],
      ['UNKNOWN', false],
    ] as const)('%s is finished: %s', (status, finished) => {
      expect(isFinishedRunStatus(status)).toBe(finished)
    })
  })

  describe('secrets', () => {
    it('registers TRIGGER_SECRET_KEY (required) and TRIGGER_API_URL (optional)', () => {
      expect(workflowTriggerDevSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['TRIGGER_SECRET_KEY', true],
        ['TRIGGER_API_URL', false],
      ])
      for (const definition of workflowTriggerDevSecretDefinitions) {
        expect(definition.description).toMatch(/^Trigger\.dev .+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })
  })
})
