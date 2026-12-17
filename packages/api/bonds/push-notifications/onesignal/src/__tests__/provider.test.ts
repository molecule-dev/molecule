/**
 * Tests for the OneSignal push provider and its HTTP transport. `fetch` is mocked:
 * nothing here touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

import type { DevicePushTarget } from '@molecule/api-push-notifications'
import { sendToDevices, setNativeProvider } from '@molecule/api-push-notifications'
import { getSecretDefinition } from '@molecule/api-secrets'

import { OneSignalApiError, OneSignalNotSubscribedError } from '../errors.js'
import * as barrel from '../index.js'
import { createProvider, provider } from '../provider.js'
import { createNotification, ONESIGNAL_DEFAULT_BASE_URL } from '../transport.js'

const APP_ID = '3beb3078-e0f1-4629-af17-fde833b9f716'
const API_KEY = 'os_v2_app_test_key'
const SUB_A = 'b2f7f966-d8cc-11e4-bed1-df8f05be55ba'
const SUB_B = '1dd608f2-c6a1-11e3-851d-000c2940e62c'
const FCM_TOKEN = 'fMEP0vJqS0:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx'
const APNS_TOKEN = 'ce777617da7f548fe7a9ab6febb56cf39fba6d382000c0395666288d961ee566'
const NOT_SUBSCRIBED = 'All included players are not subscribed'

const mockFetch = vi.fn<typeof globalThis.fetch>()

/**
 * Builds a JSON `Response` the way OneSignal answers.
 * @param body - JSON body.
 * @param status - HTTP status.
 * @param headers - Extra response headers.
 * @returns The response.
 */
const jsonResponse = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

/** One request the transport made, decoded for assertions. */
interface SentRequest {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown>
}

/**
 * Reads a request the transport made.
 * @param index - Which fetch call (0 is the first).
 * @returns Its URL, init, headers and parsed JSON body.
 */
const requestAt = (index = 0): SentRequest => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

/**
 * Resolves to the value a promise rejects with, failing if it resolves.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error('expected the promise to reject')
    },
    (error: unknown) => error,
  )

describe('@molecule/api-push-notifications-onesignal', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env.ONESIGNAL_APP_ID = APP_ID
    process.env.ONESIGNAL_API_KEY = API_KEY
    delete process.env.ONESIGNAL_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.ONESIGNAL_APP_ID
    delete process.env.ONESIGNAL_API_KEY
    delete process.env.ONESIGNAL_BASE_URL
  })

  describe('send()', () => {
    it('POSTs a subscription ID to /notifications with Key auth and the exact payload', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-1', external_id: null }))

      const result = await createProvider().send(
        SUB_A,
        { title: 'Invoice paid', options: { body: '$49.00 received', data: { invoiceId: 42 } } },
        { ttl: 120, urgency: 'high', topic: 'billing' },
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://api.onesignal.com/notifications')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(headers.get('authorization')).toBe(`Key ${API_KEY}`)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(body).toEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_subscription_ids: [SUB_A],
        headings: { en: 'Invoice paid' },
        contents: { en: '$49.00 received' },
        data: { invoiceId: 42 },
        priority: 10,
        ttl: 120,
        collapse_id: 'billing',
        web_push_topic: 'billing',
      })
      expect(result).toEqual({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'notif-1', external_id: null }),
        notificationId: 'notif-1',
        unsubscribed: [],
      })
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('sends a non-UUID string as a raw Android FCM token on the default provider', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-2' }))

      await createProvider().send(FCM_TOKEN, { title: 'Hi' })

      expect(requestAt().body).toEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_android_reg_ids: [FCM_TOKEN],
        contents: { en: 'Hi' },
      })
    })

    it('sends a raw token as an APNs device token on an apn provider', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-3' }))

      await createProvider({ platform: 'apn' }).send(APNS_TOKEN, { title: 'Hi' })

      expect(requestAt().body).toEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_ios_tokens: [APNS_TOKEN],
        contents: { en: 'Hi' },
      })
    })

    it('sends a subscription ID the same way on an apn provider', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-4' }))

      await createProvider({ platform: 'apn' }).send(SUB_A, { title: 'Hi' })

      expect(requestAt().body.include_subscription_ids).toEqual([SUB_A])
      expect(requestAt().body).not.toHaveProperty('include_ios_tokens')
    })

    it('trims the stored string and recognizes an upper-case UUID as a subscription ID', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-5' }))

      await createProvider().send(`  ${SUB_A.toUpperCase()}\n`, { title: 'Hi' })

      expect(requestAt().body.include_subscription_ids).toEqual([SUB_A.toUpperCase()])
    })

    it('rejects a blank token before any request', async () => {
      const error = await rejectionOf(createProvider().send('   ', { title: 'Hi' }))

      expect(error).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('resolves a 2xx response that has no JSON body, with no notification ID', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 200 }))

      const result = await createProvider().send(SUB_A, { title: 'Hi' })

      expect(result).toMatchObject({ statusCode: 200, body: '' })
      expect(result).toHaveProperty('notificationId', undefined)
    })
  })

  describe('sendToTarget()', () => {
    it('targets external IDs with include_aliases and reports the notification ID', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-6', external_id: null }))

      const result = await createProvider().sendToTarget(
        { externalIds: ['user-1', 'user-2'] },
        { title: 'Order shipped', options: { body: 'On its way.' } },
      )

      expect(requestAt().body).toEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_aliases: { external_id: ['user-1', 'user-2'] },
        headings: { en: 'Order shipped' },
        contents: { en: 'On its way.' },
      })
      expect(result.notificationId).toBe('notif-6')
      expect(result.unsubscribed).toEqual([])
    })

    it('targets raw web push tokens with include_chrome_web_reg_ids', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-7' }))

      await createProvider().sendToTarget(
        { tokens: ['web-reg-1'], platform: 'web' },
        { title: 'Hi' },
      )

      expect(requestAt().body.include_chrome_web_reg_ids).toEqual(['web-reg-1'])
    })

    it('rejects a target with no recipients before any request', async () => {
      const error = await rejectionOf(
        createProvider().sendToTarget({ externalIds: [] }, { title: 'Hi' }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('resolves with the subscription IDs OneSignal skipped when others were sent to', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ id: 'notif-8', errors: { invalid_player_ids: [SUB_B] } }),
      )

      const result = await createProvider().sendToTarget(
        { subscriptionIds: [SUB_A, SUB_B] },
        { title: 'Hi' },
      )

      expect(result.notificationId).toBe('notif-8')
      expect(result.unsubscribed).toEqual([SUB_B])
    })

    it('does not treat an external ID listed in invalid_aliases as unreachable', async () => {
      // OneSignal lists an alias once per UNSUBSCRIBED subscription; the same user may
      // still have received the notification on another device.
      mockFetch.mockResolvedValue(
        jsonResponse({ id: 'notif-9', errors: { invalid_aliases: { external_id: ['user-1'] } } }),
      )

      const result = await createProvider().sendToTarget(
        { externalIds: ['user-1'] },
        { title: 'Hi' },
      )

      expect(result.notificationId).toBe('notif-9')
      expect(result.unsubscribed).toEqual([])
    })
  })

  describe('configuration', () => {
    it.each(['ONESIGNAL_APP_ID', 'ONESIGNAL_API_KEY'])(
      'throws a tagged config-missing error when %s is not set',
      async (key) => {
        delete process.env[key]

        const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

        expect((error as Error).message).toContain(`${key} is not set`)
        expect((error as { statusCode?: number }).statusCode).toBe(503)
        expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('reads the environment at send time, not when the provider is created', async () => {
      delete process.env.ONESIGNAL_APP_ID
      delete process.env.ONESIGNAL_API_KEY
      const onesignal = createProvider()

      process.env.ONESIGNAL_APP_ID = 'late-app-id'
      process.env.ONESIGNAL_API_KEY = 'late-api-key'
      process.env.ONESIGNAL_BASE_URL = 'https://late-proxy.example.com'
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-10' }))
      await onesignal.send(SUB_A, { title: 'Hi' })

      const { url, headers, body } = requestAt()
      expect(url).toBe('https://late-proxy.example.com/notifications')
      expect(headers.get('authorization')).toBe('Key late-api-key')
      expect(body.app_id).toBe('late-app-id')
    })

    it('exports the default base URL and uses it when ONESIGNAL_BASE_URL is unset', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-11' }))

      await createProvider().send(SUB_A, { title: 'Hi' })

      expect(ONESIGNAL_DEFAULT_BASE_URL).toBe('https://api.onesignal.com')
      expect(requestAt().url).toBe(`${ONESIGNAL_DEFAULT_BASE_URL}/notifications`)
    })

    it('honors ONESIGNAL_BASE_URL and trims its trailing slashes', async () => {
      process.env.ONESIGNAL_BASE_URL = 'https://onesignal-proxy.example.com/v1//'
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-12' }))

      await createProvider().send(SUB_A, { title: 'Hi' })

      expect(requestAt().url).toBe('https://onesignal-proxy.example.com/v1/notifications')
    })

    it('prefers explicit config over the environment', async () => {
      process.env.ONESIGNAL_BASE_URL = 'https://env.example.com'
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-13' }))

      await createProvider({
        appId: 'config-app-id',
        apiKey: 'config-api-key',
        baseUrl: 'https://config.example.com/',
      }).send(SUB_A, { title: 'Hi' })

      const { url, headers, body } = requestAt()
      expect(url).toBe('https://config.example.com/notifications')
      expect(headers.get('authorization')).toBe('Key config-api-key')
      expect(body.app_id).toBe('config-app-id')
    })

    it('configure() replaces the overrides and keeps the platform', async () => {
      mockFetch.mockImplementation(async () => jsonResponse({ id: 'notif-14' }))
      const onesignal = createProvider({ platform: 'apn', apiKey: 'first-key' })

      onesignal.configure({ apiKey: 'second-key' })
      await onesignal.send(APNS_TOKEN, { title: 'Hi' })

      expect(onesignal.platform).toBe('apn')
      expect(requestAt(0).headers.get('authorization')).toBe('Key second-key')
      expect(requestAt(0).body.include_ios_tokens).toEqual([APNS_TOKEN])

      onesignal.configure()
      await onesignal.send(APNS_TOKEN, { title: 'Hi' })

      expect(onesignal.platform).toBe('apn')
      expect(requestAt(1).headers.get('authorization')).toBe(`Key ${API_KEY}`)

      onesignal.configure({ platform: 'fcm' })
      expect(onesignal.platform).toBe('fcm')
    })
  })

  describe('vendor errors', () => {
    it('maps a 400 with string errors to an untagged OneSignalApiError and reports it', async () => {
      const message = 'Incorrect subscription_id format in include_subscription_ids'
      mockFetch.mockResolvedValue(jsonResponse({ errors: [message] }, 400))

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      expect(error).toBeInstanceOf(OneSignalApiError)
      if (!(error instanceof OneSignalApiError)) throw new Error('unreachable')
      expect(error.name).toBe('OneSignalApiError')
      expect(error.status).toBe(400)
      expect(error.code).toBeUndefined()
      expect(error.body).toEqual({ errors: [message], code: undefined })
      expect(error.retryAfter).toBeUndefined()
      expect(error.message).toBe(`OneSignal API error 400: ${message}`)
      // Not a tagged molecule error: the API middleware must NOT echo OneSignal's status.
      expect((error as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-onesignal',
        operation: 'send',
        error: { name: 'OneSignalHttp400' },
      })
    })

    it('reads the code and title of object-form error entries', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(
          { errors: [{ code: 'forbidden', title: 'Access denied' }, { code: 'x' }] },
          403,
        ),
      )

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalApiError)) throw new Error('expected OneSignalApiError')
      expect(error.status).toBe(403)
      expect(error.code).toBe('forbidden')
      expect(error.body).toEqual({ errors: ['Access denied', '{"code":"x"}'], code: 'forbidden' })
      expect(error.message).toBe('OneSignal API error 403 (forbidden): Access denied; {"code":"x"}')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-onesignal',
        operation: 'send',
        error: { name: 'OneSignalHttp403' },
      })
    })

    it('exposes Retry-After seconds on a 429', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ errors: ['API rate limit exceeded'] }, 429, { 'retry-after': '30' }),
      )

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalApiError)) throw new Error('expected OneSignalApiError')
      expect(error.status).toBe(429)
      expect(error.retryAfter).toBe(30)
      expect(error.message).toBe('OneSignal API error 429: API rate limit exceeded')
    })

    it('ignores a Retry-After header that is not a number of seconds', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ errors: ['Service temporarily unavailable'] }, 503, {
          'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT',
        }),
      )

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalApiError)) throw new Error('expected OneSignalApiError')
      expect(error.retryAfter).toBeUndefined()
    })

    it('maps a non-JSON 5xx body (a gateway page) to a OneSignalApiError', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalApiError)) throw new Error('expected OneSignalApiError')
      expect(error.status).toBe(502)
      expect(error.code).toBeUndefined()
      expect(error.body).toBeUndefined()
      expect(error.message).toBe('OneSignal API error 502: <html>Bad Gateway</html>')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-onesignal',
        operation: 'send',
        error: { name: 'OneSignalHttp502' },
      })
    })

    it.each([
      ['a string', { errors: 'Bad request' }, 'Bad request'],
      ['a keyed object', { errors: { invalid_aliases: {} } }, '{"invalid_aliases":{}}'],
      ['missing', {}, '{}'],
    ])('reports an error body whose errors field is %s', async (_label, payload, detail) => {
      mockFetch.mockResolvedValue(jsonResponse(payload, 400))

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalApiError)) throw new Error('expected OneSignalApiError')
      expect(error.message).toBe(`OneSignal API error 400: ${detail}`)
    })

    it('says so when an error response has no body at all', async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 500 }))

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      expect((error as Error).message).toBe('OneSignal API error 500: no response body')
    })

    it('rethrows a network failure unchanged and reports it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(failure)

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      expect(error).toBe(failure)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-onesignal',
        operation: 'send',
        error: { name: 'OneSignalNetworkError' },
      })
    })
  })

  describe('recipients OneSignal did not send to', () => {
    it('rejects an HTTP 200 with an empty id as a 410, without calling it a vendor failure', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: '', errors: [NOT_SUBSCRIBED] }))

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      expect(error).toBeInstanceOf(OneSignalNotSubscribedError)
      if (!(error instanceof OneSignalNotSubscribedError)) throw new Error('unreachable')
      expect(error.name).toBe('OneSignalNotSubscribedError')
      expect(error.statusCode).toBe(410)
      expect(error.recipients).toEqual([SUB_A])
      expect(error.reasons).toEqual([NOT_SUBSCRIBED])
      expect(error.message).toBe(`OneSignal sent nothing to 1 recipient: ${NOT_SUBSCRIBED}`)
      // No errorKey: the API middleware only echoes errors carrying BOTH tags.
      expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('rejects when the only subscription ID is reported unsubscribed', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ id: 'notif-15', errors: { invalid_player_ids: [SUB_A] } }),
      )

      const error = await rejectionOf(createProvider().send(SUB_A, { title: 'Hi' }))

      if (!(error instanceof OneSignalNotSubscribedError)) throw new Error('expected 410 error')
      expect(error.statusCode).toBe(410)
      expect(error.recipients).toEqual([SUB_A])
      expect(error.message).toBe('OneSignal sent nothing to 1 recipient: not subscribed to push')
    })

    it('rejects an external-ID send that reached no subscribed device', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: '', errors: [NOT_SUBSCRIBED] }))

      const error = await rejectionOf(
        createProvider().sendToTarget({ externalIds: ['user-1', 'user-2'] }, { title: 'Hi' }),
      )

      if (!(error instanceof OneSignalNotSubscribedError)) throw new Error('expected 410 error')
      expect(error.recipients).toEqual(['user-1', 'user-2'])
      expect(error.message).toBe(`OneSignal sent nothing to 2 recipients: ${NOT_SUBSCRIBED}`)
    })

    it('rejects an empty id even for a hand-built request that names no recipients', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: '', errors: [NOT_SUBSCRIBED] }))

      const error = await rejectionOf(
        createNotification({ target_channel: 'push', contents: { en: 'Hi' } }),
      )

      if (!(error instanceof OneSignalNotSubscribedError)) throw new Error('expected 410 error')
      expect(error.recipients).toEqual([])
    })
  })

  describe('sendMany()', () => {
    it('returns an empty list without any request for no tokens', async () => {
      expect(await createProvider().sendMany([], { title: 'Hi' })).toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sends subscription IDs and raw tokens as one request each and keeps the input order', async () => {
      mockFetch.mockImplementation(async (_input, init) =>
        String(init?.body).includes('include_subscription_ids')
          ? jsonResponse({ id: 'notif-subscriptions' })
          : jsonResponse({ id: 'notif-tokens' }),
      )
      const tokens = [SUB_A, FCM_TOKEN, `${SUB_B} `, '   ']

      const results = await createProvider().sendMany(
        tokens,
        { title: 'Hello', options: { body: 'World' } },
        { ttl: 60 },
      )

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const bodies = [requestAt(0).body, requestAt(1).body]
      expect(bodies).toContainEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_subscription_ids: [SUB_A, SUB_B],
        headings: { en: 'Hello' },
        contents: { en: 'World' },
        ttl: 60,
      })
      expect(bodies).toContainEqual({
        app_id: APP_ID,
        target_channel: 'push',
        include_android_reg_ids: [FCM_TOKEN],
        headings: { en: 'Hello' },
        contents: { en: 'World' },
        ttl: 60,
      })
      expect(results.map((entry) => entry.token)).toEqual(tokens)
      expect(results[0].result).toMatchObject({
        statusCode: 200,
        notificationId: 'notif-subscriptions',
      })
      expect(results[1].result).toMatchObject({ statusCode: 200, notificationId: 'notif-tokens' })
      expect(results[2].result).toMatchObject({
        statusCode: 200,
        notificationId: 'notif-subscriptions',
      })
      expect(results[3].result).toBeUndefined()
      expect(results[3].error).toBeInstanceOf(TypeError)
      expect(results.slice(0, 3).every((entry) => entry.error === undefined)).toBe(true)
    })

    it('gives an unsubscribed subscription ID a 410 error and the rest a result', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ id: 'notif-16', errors: { invalid_player_ids: [SUB_B] } }),
      )

      const results = await createProvider().sendMany([SUB_A, SUB_B], { title: 'Hi' })

      expect(results[0].error).toBeUndefined()
      expect(results[0].result).toMatchObject({ notificationId: 'notif-16' })
      expect(results[1].result).toBeUndefined()
      expect(results[1].error).toBeInstanceOf(OneSignalNotSubscribedError)
      expect(results[1].error).toMatchObject({ statusCode: 410, recipients: [SUB_B] })
    })

    it('gives every token its own 410 error when the request reached nobody', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: '', errors: [NOT_SUBSCRIBED] }))

      const results = await createProvider().sendMany([SUB_A, SUB_B], { title: 'Hi' })

      expect(results).toHaveLength(2)
      expect(results[0].error).toMatchObject({
        statusCode: 410,
        recipients: [SUB_A],
        reasons: [NOT_SUBSCRIBED],
      })
      expect(results[1].error).toMatchObject({
        statusCode: 410,
        recipients: [SUB_B],
        reasons: [NOT_SUBSCRIBED],
      })
      expect(results.every((entry) => entry.result === undefined)).toBe(true)
    })

    it('reports a failed request on every token of that batch only', async () => {
      mockFetch.mockImplementation(async (_input, init) =>
        String(init?.body).includes('include_subscription_ids')
          ? jsonResponse({ errors: ['API rate limit exceeded'] }, 429, { 'retry-after': '5' })
          : jsonResponse({ id: 'notif-17' }),
      )

      const results = await createProvider().sendMany([SUB_A, FCM_TOKEN, SUB_B], { title: 'Hi' })

      expect(results[0].error).toBeInstanceOf(OneSignalApiError)
      expect(results[0].error).toMatchObject({ status: 429, retryAfter: 5 })
      expect(results[2].error).toBe(results[0].error)
      expect(results[1].error).toBeUndefined()
      expect(results[1].result).toMatchObject({ notificationId: 'notif-17' })
      expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('wraps a non-Error rejection so every entry carries an Error', async () => {
      mockFetch.mockRejectedValue('socket hang up')

      const results = await createProvider().sendMany([SUB_A], { title: 'Hi' })

      expect(results[0].error).toBeInstanceOf(Error)
      expect(results[0].error?.message).toBe('socket hang up')
    })

    it('splits more than 20,000 subscription IDs across requests', async () => {
      mockFetch.mockImplementation(async () => jsonResponse({ id: 'notif-18' }))
      const ids = Array.from(
        { length: 20_001 },
        (_unused, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      )

      const results = await createProvider().sendMany(ids, { title: 'Hi' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).body.include_subscription_ids).toHaveLength(20_000)
      expect(requestAt(1).body.include_subscription_ids).toEqual([ids[20_000]])
      expect(results).toHaveLength(20_001)
      expect(results.every((entry) => entry.result !== undefined)).toBe(true)
    })

    it('splits more than 2,000 raw tokens across requests', async () => {
      mockFetch.mockImplementation(async () => jsonResponse({ id: 'notif-19' }))
      const tokens = Array.from({ length: 2_001 }, (_unused, index) => `fcm-token:${index}`)

      await createProvider().sendMany(tokens, { title: 'Hi' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).body.include_android_reg_ids).toHaveLength(2_000)
      expect(requestAt(1).body.include_android_reg_ids).toEqual(['fcm-token:2000'])
    })
  })

  describe('exported provider', () => {
    it('is a lazily created NativePushProvider for the fcm platform', () => {
      expect(provider.platform).toBe('fcm')
      expect(typeof provider.send).toBe('function')
      expect(typeof provider.sendMany).toBe('function')
      expect(typeof provider.sendToTarget).toBe('function')
      expect(typeof provider.configure).toBe('function')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('createProvider() reports the platform it was given', () => {
      expect(createProvider().platform).toBe('fcm')
      expect(createProvider({ platform: 'apn' }).platform).toBe('apn')
    })

    it('sends through the shared provider with credentials from the environment', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ id: 'notif-20' }))

      const result = await provider.send(SUB_A, { title: 'Hi' })

      expect(result.statusCode).toBe(200)
      expect(requestAt().headers.get('authorization')).toBe(`Key ${API_KEY}`)
      expect(requestAt().body.app_id).toBe(APP_ID)
    })

    it('serves sendToDevices() from the core once bonded, with prunable 410 errors', async () => {
      mockFetch.mockImplementation(async (_input, init) =>
        String(init?.body).includes(SUB_B)
          ? jsonResponse({ id: '', errors: [NOT_SUBSCRIBED] })
          : jsonResponse({ id: 'notif-21' }),
      )
      setNativeProvider('fcm', provider)
      setNativeProvider('apn', createProvider({ platform: 'apn' }))
      const devices: DevicePushTarget[] = [
        { id: 'android', pushPlatform: 'fcm', pushSubscription: { registrationId: SUB_A } },
        { id: 'gone', pushPlatform: 'fcm', pushSubscription: { registrationId: SUB_B } },
        { id: 'iphone', pushPlatform: 'apn', pushSubscription: { registrationId: APNS_TOKEN } },
      ]

      const results = await sendToDevices(devices, { title: 'New message' })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(results[0].result?.statusCode).toBe(200)
      expect((results[1].error as { statusCode?: number } | undefined)?.statusCode).toBe(410)
      expect(results[2].result?.statusCode).toBe(200)
      expect(requestAt(2).body.include_ios_tokens).toEqual([APNS_TOKEN])
    })
  })

  describe('package exports', () => {
    it('exports the public API from the barrel', () => {
      expect(barrel.provider).toBe(provider)
      expect(barrel.createProvider).toBe(createProvider)
      expect(barrel.createNotification).toBe(createNotification)
      expect(typeof barrel.buildOneSignalNotification).toBe('function')
      expect(barrel.OneSignalApiError).toBe(OneSignalApiError)
      expect(barrel.OneSignalNotSubscribedError).toBe(OneSignalNotSubscribedError)
      expect(barrel.ONESIGNAL_DEFAULT_BASE_URL).toBe('https://api.onesignal.com')
      expect(barrel.pushNotificationsOnesignalSecretDefinitions.map((d) => d.key)).toEqual([
        'ONESIGNAL_APP_ID',
        'ONESIGNAL_API_KEY',
        'ONESIGNAL_BASE_URL',
      ])
    })

    it('registers its secrets with @molecule/api-secrets, with setup instructions', () => {
      expect(getSecretDefinition('ONESIGNAL_APP_ID')?.required).toBe(true)
      expect(getSecretDefinition('ONESIGNAL_API_KEY')?.required).toBe(true)
      expect(getSecretDefinition('ONESIGNAL_BASE_URL')?.required).toBe(false)
      for (const definition of barrel.pushNotificationsOnesignalSecretDefinitions) {
        expect(definition.description).toMatch(/^OneSignal .+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\/documentation\.onesignal\.com\//)
        expect(definition.example).toBeTruthy()
      }
    })
  })
})
