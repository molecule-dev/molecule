/**
 * Unit tests for the Microsoft Teams channel provider.
 *
 * `globalThis.fetch` is stubbed with a mock — no network call is ever made —
 * and `trackBondFailure` is mocked so the telemetry contract is asserted
 * exactly.
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { OutboundMessage } from '@molecule/api-channel'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  buildAdaptiveCard,
  buildOutgoingWebhookReply,
  createProvider,
  provider,
  TEAMS_DEFAULT_BASE_URL,
  TEAMS_WEBHOOK_RECIPIENT,
  TeamsApiError,
} from '../provider.js'
import { channelTeamsSecretDefinitions } from '../secrets.js'
import type { AdaptiveCard, TeamsGraphMessageRequest, TeamsWorkflowPayload } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<typeof fetch>()

const WEBHOOK_URL =
  'https://prod-00.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=SECRETSIG'
const ACCESS_TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.test-token'
const TEAM_ID = '11111111-2222-3333-4444-555555555555'
const CHANNEL_ID = '19:abcdef0123456789@thread.tacv2'
const GRAPH_RECIPIENT = `${TEAM_ID}/${CHANNEL_ID}`
const GRAPH_MESSAGES_URL = `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/${encodeURIComponent(CHANNEL_ID)}/messages`
/** Base64 of 32 random-looking bytes — the shape of a real outgoing-webhook security token. */
const WEBHOOK_SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64')

const ENV_KEYS = [
  'TEAMS_ACCESS_TOKEN',
  'TEAMS_WEBHOOK_URL',
  'TEAMS_WEBHOOK_SECRET',
  'TEAMS_BASE_URL',
] as const

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/**
 * Returns the URL and init of the nth fetch call.
 *
 * @param index - Call index.
 * @returns The URL string and request init.
 */
function fetchCall(index = 0): { url: string; init: RequestInit } {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  return { url: String(call[0]), init: call[1] ?? {} }
}

/**
 * Parses the JSON body of the nth fetch call.
 *
 * @param index - Call index.
 * @returns The parsed body.
 */
function fetchBody<T>(index = 0): T {
  return JSON.parse(String(fetchCall(index).init.body)) as T
}

/**
 * Fails the test when a call that should reject resolves instead (always throws).
 */
function resolvedUnexpectedly(): never {
  throw new Error('expected the call to reject, but it resolved')
}

/**
 * Narrows a rejection reason to an `Error`.
 *
 * @param caught - The rejection reason.
 * @returns The error.
 */
function asError(caught: unknown): Error {
  if (caught instanceof Error) return caught
  throw new Error(`expected an Error rejection, got ${String(caught)}`, { cause: caught })
}

/**
 * Narrows a rejection reason to a {@link TeamsApiError}.
 *
 * @param caught - The rejection reason.
 * @returns The Teams API error.
 */
function asTeamsApiError(caught: unknown): TeamsApiError {
  if (caught instanceof TeamsApiError) return caught
  throw new Error(`expected a TeamsApiError rejection, got ${String(caught)}`, { cause: caught })
}

/**
 * Signs a body the way a Teams outgoing webhook does.
 *
 * @param body - Raw body.
 * @param secret - Base64 security token.
 * @returns The `Authorization` header value.
 */
function sign(body: string | Uint8Array, secret = WEBHOOK_SECRET): string {
  return `HMAC ${createHmac('sha256', Buffer.from(secret, 'base64')).update(body).digest('base64')}`
}

/** A realistic outgoing-webhook activity. */
function activity(): Record<string, unknown> {
  return {
    type: 'message',
    id: '1700000000999',
    timestamp: '2023-11-14T22:13:20.000Z',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    channelId: 'msteams',
    from: {
      id: '29:1abcUserId',
      name: 'Ada Lovelace',
      aadObjectId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    },
    conversation: {
      isGroup: true,
      id: '19:abcdef0123456789@thread.tacv2;messageid=1700000000123',
      conversationType: 'channel',
    },
    recipient: null,
    textFormat: 'plain',
    text: '<at>OrderBot</at> status of <at>Grace Hopper</at> order 42\n',
    attachments: [
      {
        contentType: 'text/html',
        content:
          '<div><span itemtype="http://schema.skype.com/Mention">OrderBot</span> status</div>',
      },
      {
        contentType: 'image/png',
        contentUrl: 'https://us-api.asm.skype.com/v1/objects/0-abc/views/imgo',
        name: 'screenshot.png',
      },
    ],
    entities: [
      { type: 'clientInfo', locale: 'en-US' },
      {
        type: 'mention',
        mentioned: { id: '28:webhook-id', name: 'OrderBot' },
        text: '<at>OrderBot</at>',
      },
      {
        type: 'mention',
        mentioned: { id: '29:grace-id', name: 'Grace Hopper' },
        text: '<at>Grace Hopper</at>',
      },
    ],
    channelData: {
      teamsChannelId: '19:abcdef0123456789@thread.tacv2',
      teamsTeamId: '19:generalchannel@thread.tacv2',
      tenant: { id: 'tenant-id' },
    },
  }
}

describe('@molecule/api-channel-teams', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    for (const key of ENV_KEYS) delete process.env[key]
  })

  describe('provider shape', () => {
    it('exports a typed default provider named "teams" with every ChannelProvider method', () => {
      expect(provider.name).toBe('teams')
      expect(typeof provider.sendMessage).toBe('function')
      expect(typeof provider.verifyWebhookSignature).toBe('function')
      expect(typeof provider.parseInbound).toBe('function')
      expect(typeof provider.listSupportedFeatures).toBe('function')
    })

    it('exports the Graph base URL and the webhook recipient constants', () => {
      expect(TEAMS_DEFAULT_BASE_URL).toBe('https://graph.microsoft.com/v1.0')
      expect(TEAMS_WEBHOOK_RECIPIENT).toBe('webhook')
    })

    it('reports the documented capability matrix as a fresh object per call', () => {
      const teams = createProvider()
      const features = teams.listSupportedFeatures()

      expect(features).toEqual({
        text: true,
        buttons: false,
        attachments: true,
        threads: true,
        signedWebhooks: true,
      })
      expect(teams.listSupportedFeatures()).not.toBe(features)
    })
  })

  describe('secrets', () => {
    it('defines every TEAMS_* key as optional with a labelled description and help URL', () => {
      expect(channelTeamsSecretDefinitions.map((d) => d.key)).toEqual([
        'TEAMS_WEBHOOK_URL',
        'TEAMS_ACCESS_TOKEN',
        'TEAMS_WEBHOOK_SECRET',
        'TEAMS_BASE_URL',
      ])
      for (const definition of channelTeamsSecretDefinitions) {
        expect(definition.required).toBe(false)
        expect(definition.description).toMatch(/^[^—]+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
      }
    })

    it('registers the definitions with the secrets registry at import time', () => {
      expect(getSecretDefinition('TEAMS_ACCESS_TOKEN')?.helpUrl).toBe(
        'https://learn.microsoft.com/en-us/graph/api/channel-post-messages',
      )
      expect(getSecretDefinition('TEAMS_WEBHOOK_URL')).toBeDefined()
    })
  })

  describe('sendMessage via the Workflows webhook', () => {
    it('POSTs an Adaptive Card payload to TEAMS_WEBHOOK_URL and returns the workflow run id', async () => {
      process.env.TEAMS_WEBHOOK_URL = WEBHOOK_URL
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 202, headers: { 'x-ms-workflow-run-id': 'run-08585' } }),
      )

      const result = await createProvider().sendMessage('webhook', {
        kind: 'text',
        text: 'Order #1042 shipped',
      })

      expect(mockFetch).toHaveBeenCalledOnce()
      const { url, init } = fetchCall()
      expect(url).toBe(WEBHOOK_URL)
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        Accept: 'application/json',
      })
      expect(fetchBody<TeamsWorkflowPayload>()).toEqual({
        type: 'message',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.card.adaptive',
            contentUrl: null,
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [{ type: 'TextBlock', text: 'Order #1042 shipped', wrap: true }],
            },
          },
        ],
      })
      expect(result.messageId).toBe('run-08585')
      expect(result.deliveredAt).toBeInstanceOf(Date)
    })

    it('falls back to a generated UUID when the workflow returns no run id', async () => {
      process.env.TEAMS_WEBHOOK_URL = WEBHOOK_URL
      mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }))

      const result = await createProvider().sendMessage('webhook', { kind: 'text', text: 'hi' })

      expect(result.messageId).toMatch(/^[0-9a-f-]{36}$/)
    })

    it('ignores thread_id on the webhook transport', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 202 }))

      await createProvider({ webhookUrl: WEBHOOK_URL }).sendMessage('webhook', {
        kind: 'text',
        text: 'reply',
        thread_id: '1700000000000',
      })

      expect(fetchCall().url).toBe(WEBHOOK_URL)
      expect(JSON.stringify(fetchBody())).not.toContain('1700000000000')
    })

    it('prefers config.webhookUrl over the environment', async () => {
      process.env.TEAMS_WEBHOOK_URL = 'https://env.example.com/hook'
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 202 }))

      await createProvider({ webhookUrl: WEBHOOK_URL }).sendMessage('webhook', {
        kind: 'text',
        text: 'x',
      })

      expect(fetchCall().url).toBe(WEBHOOK_URL)
    })

    it('reads TEAMS_WEBHOOK_URL lazily on each call, not at construction', async () => {
      const teams = createProvider()
      process.env.TEAMS_WEBHOOK_URL = WEBHOOK_URL
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 202 }))

      await teams.sendMessage('webhook', { kind: 'text', text: 'late secret' })

      expect(fetchCall().url).toBe(WEBHOOK_URL)
    })

    it('throws configNotConfiguredError and records telemetry when TEAMS_WEBHOOK_URL is missing', async () => {
      const error = await createProvider()
        .sendMessage('webhook', { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asError)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(error.message).toContain('TEAMS_WEBHOOK_URL is not set')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsNotConfigured' },
      })
    })

    it('rejects a non-https webhook URL without echoing it', async () => {
      const insecure = 'http://prod-00.westus.logic.azure.com/workflows/abc?sig=LEAKME'

      const error = await createProvider({ webhookUrl: insecure })
        .sendMessage('webhook', { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asError)

      expect(error.message).toMatch(/TEAMS_WEBHOOK_URL is not an https URL/)
      expect(error.message).not.toContain('LEAKME')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsError' },
      })
    })

    it('throws TeamsApiError and records telemetry on a non-JSON 5xx from the workflow', async () => {
      mockFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))

      const error = await createProvider({ webhookUrl: WEBHOOK_URL })
        .sendMessage('webhook', { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asTeamsApiError)

      expect(error).toBeInstanceOf(TeamsApiError)
      expect(error.name).toBe('TeamsApiError')
      expect(error.status).toBe(502)
      expect(error.code).toBeUndefined()
      expect(error.body).toBeUndefined()
      expect(error.message).toBe('Microsoft Teams API error 502: Bad Gateway')
      expect(error.message).not.toContain('SECRETSIG')
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsHttp502' },
      })
    })

    it('surfaces the workflow error code from a JSON 400', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          error: { code: 'TriggerInputSchemaMismatch', message: 'The input body does not match.' },
        }),
      )

      const error = await createProvider({ webhookUrl: WEBHOOK_URL })
        .sendMessage('webhook', { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asTeamsApiError)

      expect(error.code).toBe('TriggerInputSchemaMismatch')
      expect(error.body).toEqual({
        code: 'TriggerInputSchemaMismatch',
        message: 'The input body does not match.',
      })
      expect(error.message).toBe(
        'Microsoft Teams API error 400 (TriggerInputSchemaMismatch): The input body does not match.',
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsHttp400' },
        detail: 'TriggerInputSchemaMismatch',
      })
    })

    it('records telemetry and rethrows the original error on a network failure', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      await expect(
        createProvider({ webhookUrl: WEBHOOK_URL }).sendMessage('webhook', {
          kind: 'text',
          text: 'x',
        }),
      ).rejects.toBe(networkError)

      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsTypeError' },
      })
    })

    it('records a timeout as its own failure class', async () => {
      mockFetch.mockRejectedValueOnce(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      )

      await expect(
        createProvider({ webhookUrl: WEBHOOK_URL, timeoutMs: 5 }).sendMessage('webhook', {
          kind: 'text',
          text: 'x',
        }),
      ).rejects.toThrow('timeout')

      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.webhook',
        error: { name: 'TeamsTimeoutError' },
      })
    })
  })

  describe('sendMessage via Microsoft Graph', () => {
    it('POSTs a plain-text chatMessage with the bearer token and returns the Graph id', async () => {
      process.env.TEAMS_ACCESS_TOKEN = ACCESS_TOKEN
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, { id: '1700000000456', createdDateTime: '2023-11-14T22:13:21.5Z' }),
      )

      const result = await createProvider().sendMessage(GRAPH_RECIPIENT, {
        kind: 'text',
        text: 'Deploy finished <ok>',
      })

      const { url, init } = fetchCall()
      expect(url).toBe(GRAPH_MESSAGES_URL)
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${ACCESS_TOKEN}`,
      })
      expect(fetchBody<TeamsGraphMessageRequest>()).toEqual({
        body: { contentType: 'text', content: 'Deploy finished <ok>' },
      })
      expect(result).toEqual({
        messageId: '1700000000456',
        deliveredAt: new Date('2023-11-14T22:13:21.500Z'),
      })
    })

    it('posts to /replies under the root message when thread_id is set', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: '1700000000789' }))

      await createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(GRAPH_RECIPIENT, {
        kind: 'text',
        text: 'reply',
        thread_id: '1700000000123',
      })

      expect(fetchCall().url).toBe(`${GRAPH_MESSAGES_URL}/1700000000123/replies`)
    })

    it('sends rich messages as a card attachment with https buttons as Action.OpenUrl', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'm1' }))
      const message: OutboundMessage = {
        kind: 'rich',
        text: 'Build failed',
        buttons: [
          { label: 'Open logs', value: 'https://ci.example.com/runs/42' },
          { label: 'Retry', value: 'retry-42' },
        ],
      }

      await createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(GRAPH_RECIPIENT, message)

      const request = fetchBody<TeamsGraphMessageRequest>()
      expect(request.attachments).toHaveLength(1)
      const attachment = request.attachments?.[0]
      expect(attachment?.contentType).toBe('application/vnd.microsoft.card.adaptive')
      expect(attachment?.contentUrl).toBeNull()
      expect(request.body).toEqual({
        contentType: 'html',
        content: `<attachment id="${attachment?.id}"></attachment>`,
      })
      const card = JSON.parse(attachment?.content ?? '{}') as AdaptiveCard
      expect(card.body).toEqual([{ type: 'TextBlock', text: 'Build failed', wrap: true }])
      expect(card.actions).toEqual([
        { type: 'Action.OpenUrl', title: 'Open logs', url: 'https://ci.example.com/runs/42' },
      ])
    })

    it('renders https image and file attachments in the card and drops unusable ones', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'm2' }))

      await createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(GRAPH_RECIPIENT, {
        kind: 'media',
        attachments: [
          {
            url: 'https://cdn.example.com/chart.png',
            contentType: 'image/png',
            caption: 'Q3 chart',
          },
          {
            url: 'https://cdn.example.com/r.pdf',
            contentType: 'application/pdf',
            filename: 'report [Q3].pdf',
          },
          { url: 'http://insecure.example.com/x.png', contentType: 'image/png' },
          { data: new Uint8Array([1, 2, 3]), filename: 'inline.bin' },
        ],
      })

      const request = fetchBody<TeamsGraphMessageRequest>()
      const card = JSON.parse(request.attachments?.[0]?.content ?? '{}') as AdaptiveCard
      expect(card.body).toEqual([
        { type: 'Image', url: 'https://cdn.example.com/chart.png', altText: 'Q3 chart' },
        { type: 'TextBlock', text: 'Q3 chart', wrap: true, isSubtle: true },
        {
          type: 'TextBlock',
          text: '[report \\[Q3\\].pdf](https://cdn.example.com/r.pdf)',
          wrap: true,
        },
      ])
      expect(card.actions).toBeUndefined()
    })

    it('calls a token function on every send and trims its result', async () => {
      const getToken = vi.fn(async () => ` ${ACCESS_TOKEN}\n`)
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'a' }))
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'b' }))
      const teams = createProvider({ accessToken: getToken })

      await teams.sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'one' })
      await teams.sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'two' })

      expect(getToken).toHaveBeenCalledTimes(2)
      expect(fetchCall(1).init.headers).toMatchObject({ Authorization: `Bearer ${ACCESS_TOKEN}` })
    })

    it('rejects a token with inner whitespace without echoing it or calling fetch', async () => {
      const error = await createProvider({ accessToken: 'abc def-SECRET' })
        .sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asError)

      expect(error.message).toMatch(/TEAMS_ACCESS_TOKEN contains whitespace/)
      expect(error.message).not.toContain('SECRET')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws configNotConfiguredError and records telemetry when TEAMS_ACCESS_TOKEN is missing', async () => {
      const error = await createProvider()
        .sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asError)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(error.message).toContain('TEAMS_ACCESS_TOKEN is not set')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.graph',
        error: { name: 'TeamsNotConfigured' },
      })
    })

    it('honors TEAMS_BASE_URL (trailing slash trimmed)', async () => {
      process.env.TEAMS_BASE_URL = 'https://graph.microsoft.us/v1.0/'
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'gov' }))

      await createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(GRAPH_RECIPIENT, {
        kind: 'text',
        text: 'x',
      })

      expect(fetchCall().url).toBe(
        `https://graph.microsoft.us/v1.0/teams/${TEAM_ID}/channels/${encodeURIComponent(CHANNEL_ID)}/messages`,
      )
    })

    it('prefers config.baseUrl over TEAMS_BASE_URL', async () => {
      process.env.TEAMS_BASE_URL = 'https://env.example.com'
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'p' }))

      await createProvider({
        accessToken: ACCESS_TOKEN,
        baseUrl: 'http://localhost:9999',
      }).sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })

      expect(fetchCall().url).toMatch(/^http:\/\/localhost:9999\/teams\//)
    })

    it('throws TeamsApiError with code/body and records telemetry on a Graph 403', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(403, {
          error: { code: 'Forbidden', message: 'Missing scope permissions on the request.' },
        }),
      )

      const error = await createProvider({ accessToken: ACCESS_TOKEN })
        .sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asTeamsApiError)

      expect(error).toBeInstanceOf(TeamsApiError)
      expect(error.status).toBe(403)
      expect(error.code).toBe('Forbidden')
      expect(error.body).toEqual({
        code: 'Forbidden',
        message: 'Missing scope permissions on the request.',
      })
      expect(error.message).not.toContain(ACCESS_TOKEN)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.graph',
        error: { name: 'TeamsHttp403' },
        detail: 'Forbidden',
      })
    })

    it('exposes Retry-After on a throttled 429', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          429,
          { error: { code: 'TooManyRequests', message: 'Slow down' } },
          { 'Retry-After': '7' },
        ),
      )

      const error = await createProvider({ accessToken: ACCESS_TOKEN })
        .sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asTeamsApiError)

      expect(error.status).toBe(429)
      expect(error.retryAfterSeconds).toBe(7)
    })

    it('throws TeamsApiError when a 2xx response carries no message id', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, { createdDateTime: '2023-11-14T22:13:21Z' }),
      )

      const error = await createProvider({ accessToken: ACCESS_TOKEN })
        .sendMessage(GRAPH_RECIPIENT, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asTeamsApiError)

      expect(error).toBeInstanceOf(TeamsApiError)
      expect(error.code).toBe('invalid_response')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'channel-teams',
        operation: 'sendMessage.graph',
        error: { name: 'TeamsHttp201' },
        detail: 'invalid_response',
      })
    })

    it('falls back to the current time when createdDateTime is absent', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'))
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { id: 'no-date' }))

      const result = await createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(
        GRAPH_RECIPIENT,
        { kind: 'text', text: 'x' },
      )

      expect(result.deliveredAt).toEqual(new Date('2024-01-01T00:00:00.000Z'))
    })
  })

  describe('sendMessage input validation', () => {
    it('refuses a URL recipient without echoing it, before any request or telemetry', async () => {
      const error = await createProvider({ webhookUrl: WEBHOOK_URL })
        .sendMessage(WEBHOOK_URL, { kind: 'text', text: 'x' })
        .then(resolvedUnexpectedly, asError)

      expect(error).toBeInstanceOf(TypeError)
      expect(error.message).toMatch(/pass "webhook"/)
      expect(error.message).not.toContain('SECRETSIG')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each(['general', '', 'team/channel/extra', 'team /channel'])(
      'refuses the unrecognised recipient %j',
      async (recipient) => {
        await expect(
          createProvider({ accessToken: ACCESS_TOKEN }).sendMessage(recipient, {
            kind: 'text',
            text: 'x',
          }),
        ).rejects.toThrow(/"webhook".*"<teamId>\/<channelId>"/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('refuses a message with nothing renderable', async () => {
      await expect(
        createProvider({ webhookUrl: WEBHOOK_URL }).sendMessage('webhook', {
          kind: 'rich',
          buttons: [{ label: 'Approve', value: 'approve' }],
          attachments: [{ data: new Uint8Array([1]) }],
        }),
      ).rejects.toThrow(/nothing to send/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('buildAdaptiveCard / buildOutgoingWebhookReply', () => {
    it('ignores buttons outside kind "rich"', () => {
      const card = buildAdaptiveCard({
        kind: 'text',
        text: 'hello',
        buttons: [{ label: 'Docs', value: 'https://docs.example.com' }],
      })

      expect(card).toBeDefined()
      expect(card!.actions).toBeUndefined()
      expect(card!.body).toEqual([{ type: 'TextBlock', text: 'hello', wrap: true }])
    })

    it('labels a file link with the URL host when no filename is given', () => {
      const card = buildAdaptiveCard({
        kind: 'media',
        attachments: [{ url: 'https://files.example.com/a/b' }],
      })

      expect(card?.body).toEqual([
        {
          type: 'TextBlock',
          text: '[files.example.com](https://files.example.com/a/b)',
          wrap: true,
        },
      ])
    })

    it('returns undefined when nothing can be rendered', () => {
      expect(buildAdaptiveCard({ kind: 'text' })).toBeUndefined()
    })

    it('builds the synchronous outgoing-webhook reply activity', () => {
      expect(buildOutgoingWebhookReply('Done')).toEqual({ type: 'message', text: 'Done' })
    })
  })

  describe('verifyWebhookSignature', () => {
    const body = JSON.stringify(activity())

    it('accepts a valid HMAC over a string body', () => {
      process.env.TEAMS_WEBHOOK_SECRET = WEBHOOK_SECRET

      expect(createProvider().verifyWebhookSignature({ authorization: sign(body) }, body)).toBe(
        true,
      )
    })

    it('accepts a Uint8Array body and a mixed-case header name / scheme', () => {
      const bytes = new TextEncoder().encode(body)
      const header = sign(bytes).replace('HMAC', 'hmac')

      expect(
        createProvider({ webhookSecret: WEBHOOK_SECRET }).verifyWebhookSignature(
          { Authorization: header },
          bytes,
        ),
      ).toBe(true)
    })

    it('keys the HMAC with the base64-DECODED secret, not the secret string', () => {
      const wrongKeyHeader = `HMAC ${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('base64')}`

      expect(
        createProvider({ webhookSecret: WEBHOOK_SECRET }).verifyWebhookSignature(
          { authorization: wrongKeyHeader },
          body,
        ),
      ).toBe(false)
    })

    it('rejects a tampered body', () => {
      expect(
        createProvider({ webhookSecret: WEBHOOK_SECRET }).verifyWebhookSignature(
          { authorization: sign(body) },
          `${body} `,
        ),
      ).toBe(false)
    })

    it('rejects a signature made with another secret', () => {
      const other = Buffer.from('another-secret-another-secret-00', 'utf8').toString('base64')

      expect(
        createProvider({ webhookSecret: WEBHOOK_SECRET }).verifyWebhookSignature(
          { authorization: sign(body, other) },
          body,
        ),
      ).toBe(false)
    })

    it.each([
      ['a missing header', {}],
      ['a non-HMAC scheme', { authorization: 'Bearer abc' }],
      ['a truncated digest', { authorization: 'HMAC abc=' }],
    ])('returns false for %s', (_label, headers: Record<string, string>) => {
      expect(
        createProvider({ webhookSecret: WEBHOOK_SECRET }).verifyWebhookSignature(headers, body),
      ).toBe(false)
    })

    it('returns false when no secret is configured', () => {
      expect(createProvider().verifyWebhookSignature({ authorization: sign(body) }, body)).toBe(
        false,
      )
    })

    it('returns false when the configured secret is not valid base64', () => {
      expect(
        createProvider({ webhookSecret: 'not base64!' }).verifyWebhookSignature(
          { authorization: sign(body) },
          body,
        ),
      ).toBe(false)
    })

    it('reads TEAMS_WEBHOOK_SECRET lazily and prefers config.webhookSecret', () => {
      const teams = createProvider()
      process.env.TEAMS_WEBHOOK_SECRET = WEBHOOK_SECRET
      expect(teams.verifyWebhookSignature({ authorization: sign(body) }, body)).toBe(true)

      const other = Buffer.from('another-secret-another-secret-00', 'utf8').toString('base64')
      expect(
        createProvider({ webhookSecret: other }).verifyWebhookSignature(
          { authorization: sign(body) },
          body,
        ),
      ).toBe(false)
    })
  })

  describe('parseInbound', () => {
    it('normalises an outgoing-webhook activity', () => {
      const payload = activity()

      const inbound = createProvider().parseInbound(payload)

      expect(inbound).toEqual({
        from: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        channel: 'teams',
        text: 'status of <at>Grace Hopper</at> order 42',
        attachments: [
          {
            url: 'https://us-api.asm.skype.com/v1/objects/0-abc/views/imgo',
            contentType: 'image/png',
            filename: 'screenshot.png',
          },
        ],
        thread_id: '1700000000123',
        payload,
        receivedAt: new Date('2023-11-14T22:13:20.000Z'),
      })
    })

    it('parses a raw JSON string body', () => {
      const raw = JSON.stringify(activity())

      const inbound = createProvider().parseInbound(raw)

      expect(inbound.from).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
      expect(inbound.payload).toBe(raw)
    })

    it('falls back to from.id, strips the recipient mention, and uses replyToId for the thread', () => {
      const payload = {
        type: 'message',
        id: '1700000000999',
        from: { id: '29:1abcUserId' },
        recipient: { id: '28:bot', name: 'HelpBot' },
        conversation: { id: 'a:1personal' },
        replyToId: '1700000000500',
        text: '<at>HelpBot</at>   help ',
      }

      const inbound = createProvider().parseInbound(payload)

      expect(inbound.from).toBe('29:1abcUserId')
      expect(inbound.text).toBe('help')
      expect(inbound.thread_id).toBe('1700000000500')
      expect(inbound.attachments).toBeUndefined()
    })

    it('uses the activity id as the thread when nothing else names it, and now for a bad timestamp', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-05-05T05:05:05.000Z'))

      const inbound = createProvider().parseInbound({
        type: 'message',
        id: '1700000000999',
        timestamp: 'not-a-date',
        from: { id: '29:x' },
      })

      expect(inbound.thread_id).toBe('1700000000999')
      expect(inbound.text).toBeUndefined()
      expect(inbound.receivedAt).toEqual(new Date('2024-05-05T05:05:05.000Z'))
    })

    it('throws on a string that is not JSON', () => {
      expect(() => createProvider().parseInbound('type=message')).toThrow(/not valid JSON/)
    })

    it('throws on a non-object payload', () => {
      expect(() => createProvider().parseInbound(42)).toThrow(/not an object/)
    })

    it('throws on a non-message activity', () => {
      expect(() =>
        createProvider().parseInbound({ type: 'conversationUpdate', from: { id: '29:x' } }),
      ).toThrow(/unsupported activity type "conversationUpdate"/)
    })

    it('throws when the activity has no sender', () => {
      expect(() => createProvider().parseInbound({ type: 'message', text: 'hi' })).toThrow(
        /no sender/,
      )
    })
  })
})
