/**
 * Tests for the Inngest HTTP client: Event API sends and REST API v1 lookups.
 *
 * `fetch` is stubbed — no request leaves the process.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrack } = vi.hoisted(() => ({ mockTrack: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrack,
}))

import {
  getInngestEvent,
  getInngestRun,
  INNGEST_DEFAULT_API_BASE_URL,
  INNGEST_DEFAULT_EVENT_BASE_URL,
  InngestApiError,
  listInngestEventRuns,
  sendInngestEvents,
} from '../client.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const INNGEST_ENV_KEYS = [
  'INNGEST_EVENT_KEY',
  'INNGEST_SIGNING_KEY',
  'INNGEST_SIGNING_KEY_FALLBACK',
  'INNGEST_ENV',
  'INNGEST_EVENT_BASE_URL',
  'INNGEST_API_BASE_URL',
]

/**
 * Builds a JSON `Response` the way Inngest answers.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a plain-text `Response` (a gateway page, a proxy error).
 *
 * @param status - HTTP status.
 * @param text - Body text.
 * @returns The response.
 */
const textResponse = (status: number, text: string): Response =>
  new Response(text, { status, headers: { 'Content-Type': 'text/html' } })

/**
 * Reads one request the client made.
 *
 * @param index - Which fetch call to read (0-based).
 * @returns The URL, init and headers of that call.
 */
const requestAt = (index = 0): { url: string; init: RequestInit; headers: Headers } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call #${index} was not made`)
  const [input, init] = call
  return { url: String(input), init: init ?? {}, headers: new Headers(init?.headers) }
}

const RAW_EVENT = {
  internal_id: '01HQ8PTAESBZPBDS8JTRZZYY3S',
  accountID: 'acc-uuid',
  environmentID: 'env-uuid',
  source: 'key',
  sourceID: 'key-uuid',
  receivedAt: '2026-12-17T10:00:00.000Z',
  id: 'molecule/workflow.instance.started:inst-1:abc',
  name: 'molecule/workflow.instance.started',
  data: { instanceId: 'inst-1' },
  user: null,
  ts: 1797501600000,
  v: null,
}

const RAW_RUN = {
  run_id: '01HRUN0000000000000000000A',
  run_started_at: '2026-12-17T10:00:01.000Z',
  ended_at: '2026-12-17T10:00:05.000Z',
  status: 'Completed',
  output: { emailed: true },
  function_id: 'send-receipt',
  function_version: 3,
  environment_id: 'env-uuid',
  event_id: '01HQ8PTAESBZPBDS8JTRZZYY3S',
  batch_id: null,
  original_run_id: null,
  cron: null,
}

describe('@molecule/api-workflow-inngest client', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    for (const key of INNGEST_ENV_KEYS) delete process.env[key]
    process.env.INNGEST_EVENT_KEY = 'test-event-key'
    process.env.INNGEST_SIGNING_KEY = 'signkey-test-' + '0123abcd'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  it('exports the vendor default base URLs', () => {
    expect(INNGEST_DEFAULT_EVENT_BASE_URL).toBe('https://inn.gs')
    expect(INNGEST_DEFAULT_API_BASE_URL).toBe('https://api.inngest.com')
  })

  describe('sendInngestEvents', () => {
    it('POSTs the event as a JSON array to the Event API with the event key in the path', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { ids: ['01H08W4TMBNKMEWFD0TYC532GG'], status: 200 }),
      )

      const result = await sendInngestEvents({
        name: 'app/user.signup',
        data: { userId: 'u1' },
        id: 'signup-u1',
      })

      expect(result).toEqual({ ids: ['01H08W4TMBNKMEWFD0TYC532GG'], status: 200 })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers } = requestAt()
      expect(url).toBe('https://inn.gs/e/test-event-key')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('authorization')).toBeNull()
      expect(headers.has('x-inngest-env')).toBe(false)
      expect(JSON.parse(String(init.body))).toEqual([
        { name: 'app/user.signup', data: { userId: 'u1' }, id: 'signup-u1' },
      ])
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('sends a batch in one request and returns the ids in order', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ids: ['id-a', 'id-b'], status: 200 }))

      const result = await sendInngestEvents([
        { name: 'app/a', data: {} },
        { name: 'app/b', data: { n: 2 } },
      ])

      expect(result.ids).toEqual(['id-a', 'id-b'])
      expect(JSON.parse(String(requestAt().init.body))).toHaveLength(2)
    })

    it('URL-encodes the event key and trims surrounding whitespace', async () => {
      process.env.INNGEST_EVENT_KEY = '  key/with space\n'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ids: ['x'], status: 200 }))

      await sendInngestEvents({ name: 'app/a', data: {} })

      expect(requestAt().url).toBe('https://inn.gs/e/key%2Fwith%20space')
    })

    it('honors INNGEST_EVENT_BASE_URL (trailing slash trimmed) and INNGEST_ENV', async () => {
      process.env.INNGEST_EVENT_BASE_URL = 'http://localhost:8288/'
      process.env.INNGEST_ENV = 'feature/my-branch'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ids: ['x'], status: 200 }))

      await sendInngestEvents({ name: 'app/a', data: {} })

      const { url, headers } = requestAt()
      expect(url).toBe('http://localhost:8288/e/test-event-key')
      expect(headers.get('x-inngest-env')).toBe('feature/my-branch')
    })

    it('reads the event key lazily on each call', async () => {
      process.env.INNGEST_EVENT_KEY = 'first-key'
      mockFetch.mockImplementation(async () => jsonResponse(200, { ids: ['x'], status: 200 }))

      await sendInngestEvents({ name: 'app/a', data: {} })
      process.env.INNGEST_EVENT_KEY = 'rotated-key'
      await sendInngestEvents({ name: 'app/a', data: {} })

      expect(requestAt(0).url).toBe('https://inn.gs/e/first-key')
      expect(requestAt(1).url).toBe('https://inn.gs/e/rotated-key')
    })

    it.each([[undefined], [''], ['   ']])(
      'throws a tagged config-missing error when INNGEST_EVENT_KEY is %j',
      async (value) => {
        if (value === undefined) delete process.env.INNGEST_EVENT_KEY
        else process.env.INNGEST_EVENT_KEY = value

        const error = await sendInngestEvents({ name: 'app/a', data: {} }).catch(
          (caught: unknown) => caught,
        )

        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain('INNGEST_EVENT_KEY')
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrack).not.toHaveBeenCalled()
      },
    )

    it('throws InngestApiError on a 4xx and reports it with trackBondFailure', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, { error: 'Event key not found', status: 401 }),
      )

      const error = await sendInngestEvents({ name: 'app/a', data: {} }).catch(
        (caught: unknown) => caught,
      )

      expect(error).toBeInstanceOf(InngestApiError)
      const apiError = error as InngestApiError
      expect(apiError.name).toBe('InngestApiError')
      expect(apiError.status).toBe(401)
      expect(apiError.code).toBeUndefined()
      expect(apiError.body).toEqual({ error: 'Event key not found', code: undefined, status: 401 })
      expect(apiError.message).toBe('Inngest API error 401: Event key not found')
      // Deliberately untagged so the API middleware answers 500, not Inngest's status.
      expect(apiError).not.toHaveProperty('statusCode')
      expect(apiError).not.toHaveProperty('errorKey')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'workflow-inngest',
        operation: 'send',
        error: apiError,
        detail: 'HTTP 401',
      })
    })

    it('carries a body code and falls back to the raw text for a non-JSON 5xx', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { error: 'bad', code: 'invalid_event' }))
      const coded = (await sendInngestEvents({ name: 'app/a', data: {} }).catch(
        (caught: unknown) => caught,
      )) as InngestApiError
      expect(coded.code).toBe('invalid_event')
      expect(coded.message).toBe('Inngest API error 400 (invalid_event): bad')

      mockFetch.mockResolvedValueOnce(textResponse(502, '<html>Bad Gateway</html>'))
      const gateway = (await sendInngestEvents({ name: 'app/a', data: {} }).catch(
        (caught: unknown) => caught,
      )) as InngestApiError
      expect(gateway).toBeInstanceOf(InngestApiError)
      expect(gateway.status).toBe(502)
      expect(gateway.body).toBeUndefined()
      expect(gateway.message).toBe('Inngest API error 502: <html>Bad Gateway</html>')
      expect(mockTrack).toHaveBeenCalledTimes(2)
      expect(mockTrack).toHaveBeenLastCalledWith(expect.objectContaining({ detail: 'HTTP 502' }))
    })

    it('treats a 2xx whose body reports an error status as a failure', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ids: [], status: 400, error: 'too big' }))

      const error = (await sendInngestEvents({ name: 'app/a', data: {} }).catch(
        (caught: unknown) => caught,
      )) as InngestApiError

      expect(error).toBeInstanceOf(InngestApiError)
      expect(error.status).toBe(400)
      expect(error.message).toContain('too big')
      expect(mockTrack).toHaveBeenCalledTimes(1)
    })

    it('fails when Inngest accepts fewer events than were sent', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ids: ['only-one'], status: 200 }))

      const error = (await sendInngestEvents([
        { name: 'app/a', data: {} },
        { name: 'app/b', data: {} },
      ]).catch((caught: unknown) => caught)) as InngestApiError

      expect(error).toBeInstanceOf(InngestApiError)
      expect(error.message).toContain('Inngest accepted 1 of 2 event(s)')
      expect(mockTrack).toHaveBeenCalledWith(expect.objectContaining({ operation: 'send' }))
    })

    it('rethrows a network failure unchanged after reporting it', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      await expect(sendInngestEvents({ name: 'app/a', data: {} })).rejects.toBe(networkError)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'workflow-inngest',
        operation: 'send',
        error: networkError,
      })
    })

    it('rejects malformed batches before any request', async () => {
      await expect(sendInngestEvents([])).rejects.toThrow('at least one event')
      await expect(sendInngestEvents({ name: '  ', data: {} })).rejects.toThrow(
        'needs a non-empty name',
      )
      await expect(sendInngestEvents({ name: 'x'.repeat(257), data: {} })).rejects.toThrow(
        'longer than 256 characters',
      )
      await expect(
        sendInngestEvents({ name: 'app/a', data: [] as unknown as Record<string, unknown> }),
      ).rejects.toThrow('needs a data object')
      const tooMany = Array.from({ length: 5001 }, () => ({ name: 'app/a', data: {} }))
      await expect(sendInngestEvents(tooMany)).rejects.toThrow('at most 5000 events')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })
  })

  describe('getInngestEvent', () => {
    it('GETs /v1/events/:id with the signing key as a Bearer token and normalizes the event', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { data: RAW_EVENT, metadata: { fetchedAt: 'now' } }),
      )

      const event = await getInngestEvent('01HQ8PTAESBZPBDS8JTRZZYY3S')

      expect(event).toEqual({
        internalId: '01HQ8PTAESBZPBDS8JTRZZYY3S',
        id: 'molecule/workflow.instance.started:inst-1:abc',
        name: 'molecule/workflow.instance.started',
        data: { instanceId: 'inst-1' },
        ts: 1797501600000,
        receivedAt: '2026-12-17T10:00:00.000Z',
      })
      const { url, init, headers } = requestAt()
      expect(url).toBe('https://api.inngest.com/v1/events/01HQ8PTAESBZPBDS8JTRZZYY3S')
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe('Bearer signkey-test-' + '0123abcd')
      expect(headers.get('accept')).toBe('application/json')
    })

    it('honors INNGEST_API_BASE_URL with or without a trailing /v1 and sends INNGEST_ENV', async () => {
      process.env.INNGEST_API_BASE_URL = 'http://localhost:8288/v1/'
      process.env.INNGEST_ENV = 'preview'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: RAW_EVENT }))

      await getInngestEvent('evt/1')

      expect(requestAt().url).toBe('http://localhost:8288/v1/events/evt%2F1')
      expect(requestAt().headers.get('x-inngest-env')).toBe('preview')

      process.env.INNGEST_API_BASE_URL = 'https://inngest.internal.example'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: RAW_EVENT }))
      await getInngestEvent('evt-2')
      expect(requestAt(1).url).toBe('https://inngest.internal.example/v1/events/evt-2')
    })

    it("resolves null for Inngest's JSON 404 without reporting a failure", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'event not found', status: 404 }))

      await expect(getInngestEvent('gone')).resolves.toBeNull()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('throws on a non-JSON 404 so a wrong base URL never passes for "not found"', async () => {
      mockFetch.mockResolvedValueOnce(textResponse(404, '<html>Not Found</html>'))

      const error = (await getInngestEvent('x').catch(
        (caught: unknown) => caught,
      )) as InngestApiError

      expect(error).toBeInstanceOf(InngestApiError)
      expect(error.status).toBe(404)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'getEvent', detail: 'HTTP 404' }),
      )
    })

    it('retries a 401 once with INNGEST_SIGNING_KEY_FALLBACK', async () => {
      process.env.INNGEST_SIGNING_KEY_FALLBACK = 'signkey-test-' + 'ffff0000'
      mockFetch
        .mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized', status: 401 }))
        .mockResolvedValueOnce(jsonResponse(200, { data: RAW_EVENT }))

      await expect(getInngestEvent('evt-1')).resolves.toMatchObject({
        internalId: RAW_EVENT.internal_id,
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).headers.get('authorization')).toBe('Bearer signkey-test-' + '0123abcd')
      expect(requestAt(1).headers.get('authorization')).toBe('Bearer signkey-test-' + 'ffff0000')
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('throws InngestApiError on a 401 when no fallback key is set', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized', status: 401 }))

      const error = (await getInngestEvent('evt-1').catch(
        (caught: unknown) => caught,
      )) as InngestApiError

      expect(error).toBeInstanceOf(InngestApiError)
      expect(error.status).toBe(401)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          bond: 'workflow-inngest',
          operation: 'getEvent',
          detail: 'HTTP 401',
        }),
      )
    })

    it('throws a tagged config-missing error when INNGEST_SIGNING_KEY is unset', async () => {
      delete process.env.INNGEST_SIGNING_KEY

      const error = await getInngestEvent('evt-1').catch((caught: unknown) => caught)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('INNGEST_SIGNING_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws and reports a 2xx body that breaks the v1 schema', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: { name: 'no internal id' } }))
      const shape = (await getInngestEvent('evt-1').catch(
        (caught: unknown) => caught,
      )) as InngestApiError
      expect(shape).toBeInstanceOf(InngestApiError)
      expect(shape.message).toContain('unexpected event shape')
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'getEvent', detail: 'unexpected response shape' }),
      )

      mockFetch.mockResolvedValueOnce(textResponse(200, 'not json'))
      const notJson = (await getInngestEvent('evt-1').catch(
        (caught: unknown) => caught,
      )) as InngestApiError
      expect(notJson).toBeInstanceOf(InngestApiError)
      expect(notJson.message).toContain('not a JSON object')
    })

    it('reports a network failure with the operation name', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      await expect(getInngestEvent('evt-1')).rejects.toBe(networkError)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'workflow-inngest',
        operation: 'getEvent',
        error: networkError,
      })
    })

    it('rejects an empty id before any request', async () => {
      await expect(getInngestEvent(' ')).rejects.toThrow('internalId must be a non-empty string')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('listInngestEventRuns', () => {
    it('GETs /v1/events/:id/runs and normalizes each run', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            RAW_RUN,
            { ...RAW_RUN, run_id: 'run-2', status: 'Running', ended_at: null, output: null },
          ],
          metadata: { fetchedAt: 'now' },
        }),
      )

      const runs = await listInngestEventRuns('01HQ8PTAESBZPBDS8JTRZZYY3S')

      expect(requestAt().url).toBe(
        'https://api.inngest.com/v1/events/01HQ8PTAESBZPBDS8JTRZZYY3S/runs',
      )
      expect(runs).toEqual([
        {
          runId: '01HRUN0000000000000000000A',
          functionId: 'send-receipt',
          status: 'Completed',
          startedAt: '2026-12-17T10:00:01.000Z',
          endedAt: '2026-12-17T10:00:05.000Z',
          eventId: '01HQ8PTAESBZPBDS8JTRZZYY3S',
          output: { emailed: true },
        },
        {
          runId: 'run-2',
          functionId: 'send-receipt',
          status: 'Running',
          startedAt: '2026-12-17T10:00:01.000Z',
          endedAt: null,
          eventId: '01HQ8PTAESBZPBDS8JTRZZYY3S',
          output: null,
        },
      ])
    })

    it("maps a status the v1 schema doesn't document to 'Unknown'", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { data: [{ ...RAW_RUN, status: 'Paused' }] }),
      )

      const [run] = await listInngestEventRuns('evt-1')

      expect(run?.status).toBe('Unknown')
    })

    it('resolves [] for an unknown event', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'not found', status: 404 }))

      await expect(listInngestEventRuns('gone')).resolves.toEqual([])
    })

    it('throws and reports a malformed run list', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: 'nope' }))
      await expect(listInngestEventRuns('evt-1')).rejects.toThrow('unexpected run list shape')

      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [{ run_id: 'no-function' }] }))
      await expect(listInngestEventRuns('evt-1')).rejects.toThrow('unexpected run shape')

      expect(mockTrack).toHaveBeenCalledTimes(2)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'listEventRuns' }),
      )
    })
  })

  describe('getInngestRun', () => {
    it('GETs /v1/runs/:id and normalizes the run', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: RAW_RUN }))

      const run = await getInngestRun('01HRUN0000000000000000000A')

      expect(requestAt().url).toBe('https://api.inngest.com/v1/runs/01HRUN0000000000000000000A')
      expect(run).toMatchObject({ runId: '01HRUN0000000000000000000A', status: 'Completed' })
    })

    it('resolves null for an unknown run', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'not found', status: 404 }))

      await expect(getInngestRun('gone')).resolves.toBeNull()
    })

    it('throws InngestApiError on a 5xx and reports it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(500, { error: 'Unable to load function run', status: 500 }),
      )

      const error = (await getInngestRun('run-1').catch(
        (caught: unknown) => caught,
      )) as InngestApiError

      expect(error).toBeInstanceOf(InngestApiError)
      expect(error.status).toBe(500)
      expect(error.message).toBe('Inngest API error 500: Unable to load function run')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'workflow-inngest',
        operation: 'getRun',
        error,
        detail: 'HTTP 500',
      })
    })

    it('throws and reports a malformed run body', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: null }))

      await expect(getInngestRun('run-1')).rejects.toThrow('unexpected run shape')
      expect(mockTrack).toHaveBeenCalledWith(expect.objectContaining({ operation: 'getRun' }))
    })

    it('rejects an empty id before any request', async () => {
      await expect(getInngestRun('')).rejects.toThrow('runId must be a non-empty string')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
