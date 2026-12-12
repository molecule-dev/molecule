/**
 * Firebase Cloud Messaging (FCM HTTP v1) native push provider implementation.
 *
 * Uses Node's built-in `node:crypto` (RS256 service-account JWT) and `fetch` —
 * zero external Firebase Admin SDK dependency. Supports Android and FCM-backed
 * iOS (APNs) tokens, OAuth2 token caching with concurrent-refresh coalescing,
 * and `statusCode: 410` normalization for `UNREGISTERED` tokens.
 *
 * @see https://firebase.google.com/docs/cloud-messaging/send-message#rest
 *
 * @module
 */

import { createSign } from 'node:crypto'

import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type {
  NativeSendManyResult,
  NotificationPayload,
  SendOptions,
  SendResult,
} from '@molecule/api-push-notifications'

import {
  type FcmConfig,
  FcmPushError,
  type FcmPushNotificationProvider,
  type FcmServiceAccount,
} from './types.js'

const logger = getLogger()

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const DEFAULT_FCM_BASE_URL = 'https://fcm.googleapis.com'
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'
const TOKEN_REFRESH_SKEW_MS = 60_000

interface ResolvedCredentials {
  projectId: string
  clientEmail: string
  privateKey: string
  tokenUri: string
  endpointBaseUrl: string
  fetchFn: typeof globalThis.fetch
}

interface CachedToken {
  accessToken: string
  expiresAtMs: number
}

const base64UrlEncode = (input: Buffer | string): string => {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const normalizePrivateKey = (key: string): string => key.replace(/\\n/g, '\n')

/**
 * Resolves Firebase service account credentials from explicit config or environment variables.
 *
 * @param config - Optional explicit FCM configuration.
 * @returns Resolved credentials, or `undefined` when required values are missing.
 */
function resolveCredentials(config?: FcmConfig): ResolvedCredentials | undefined {
  let parsed: Partial<FcmServiceAccount> | undefined
  const rawJson = config?.serviceAccountJson ?? process.env.FCM_SERVICE_ACCOUNT_JSON
  if (rawJson && rawJson.trim().length > 0) {
    try {
      parsed = JSON.parse(rawJson) as Partial<FcmServiceAccount>
    } catch (error) {
      throw new Error(
        `Invalid FCM_SERVICE_ACCOUNT_JSON: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  const projectId = config?.projectId ?? parsed?.project_id ?? process.env.FCM_PROJECT_ID
  const clientEmail = config?.clientEmail ?? parsed?.client_email ?? process.env.FCM_CLIENT_EMAIL
  const rawPrivateKey = config?.privateKey ?? parsed?.private_key ?? process.env.FCM_PRIVATE_KEY

  if (!projectId || !clientEmail || !rawPrivateKey) {
    return undefined
  }

  return {
    projectId,
    clientEmail,
    privateKey: normalizePrivateKey(rawPrivateKey),
    tokenUri: config?.tokenUri ?? parsed?.token_uri ?? DEFAULT_TOKEN_URI,
    endpointBaseUrl: (config?.endpointBaseUrl ?? DEFAULT_FCM_BASE_URL).replace(/\/+$/, ''),
    fetchFn: config?.fetch ?? globalThis.fetch,
  }
}

/**
 * Creates an RS256-signed OAuth2 JWT assertion for Google's service-account token endpoint.
 *
 * @param creds - Resolved service account credentials.
 * @param nowSec - Current epoch time in seconds.
 * @returns Compact JWS string (`header.payload.signature`).
 */
export function buildServiceAccountJwt(
  creds: Pick<ResolvedCredentials, 'clientEmail' | 'privateKey' | 'tokenUri'>,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: creds.clientEmail,
      sub: creds.clientEmail,
      scope: FCM_SCOPE,
      aud: creds.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  )
  const unsigned = `${header}.${claimSet}`
  const signer = createSign('RSA-SHA256')
  signer.update(unsigned)
  signer.end()
  const signature = base64UrlEncode(signer.sign(creds.privateKey))
  return `${unsigned}.${signature}`
}

/**
 * Converts arbitrary payload `data` entries into FCM HTTP v1's required `Record<string, string>`.
 *
 * @param data - Optional structured metadata attached to the notification.
 * @returns Stringified key-value pairs, or `undefined` if empty.
 */
function stringifyData(data?: Record<string, unknown>): Record<string, string> | undefined {
  if (!data) return undefined
  const entries = Object.entries(data)
  if (entries.length === 0) return undefined
  const result: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (value === undefined) continue
    result[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/**
 * Builds the FCM HTTP v1 `message` envelope from a Molecule `NotificationPayload` and `SendOptions`.
 *
 * @param token - Target device registration token.
 * @param payload - Molecule notification payload.
 * @param options - Optional delivery settings (TTL, urgency, topic).
 * @param nowSec - Current epoch time in seconds (used for `apns-expiration`).
 * @returns FCM HTTP v1 request body `{ message }`.
 */
export function buildFcmMessage(
  token: string,
  payload: NotificationPayload,
  options?: SendOptions,
  nowSec = Math.floor(Date.now() / 1000),
): { message: Record<string, unknown> } {
  const message: Record<string, unknown> = { token }
  const opts = payload.options

  if (!opts?.silent) {
    const notification: Record<string, string> = { title: payload.title }
    if (opts?.body !== undefined) notification.body = opts.body
    if (opts?.image !== undefined) notification.image = opts.image
    message.notification = notification
  }

  const data = stringifyData(opts?.data)
  if (data) {
    message.data = data
  }

  const android: Record<string, unknown> = {}
  if (options?.urgency !== undefined) {
    android.priority = options.urgency === 'high' ? 'high' : 'normal'
  }
  if (options?.ttl !== undefined) {
    android.ttl = `${Math.max(0, Math.floor(options.ttl))}s`
  }
  if (options?.topic !== undefined) {
    android.collapse_key = options.topic
  }
  const androidNotification: Record<string, string> = {}
  if (opts?.tag !== undefined) androidNotification.tag = opts.tag
  if (opts?.icon !== undefined) androidNotification.icon = opts.icon
  if (Object.keys(androidNotification).length > 0) {
    android.notification = androidNotification
  }
  if (Object.keys(android).length > 0) {
    message.android = android
  }

  const apnsHeaders: Record<string, string> = {}
  if (opts?.silent) {
    apnsHeaders['apns-push-type'] = 'background'
    apnsHeaders['apns-priority'] = '5'
  } else if (options?.urgency !== undefined) {
    apnsHeaders['apns-priority'] = options.urgency === 'high' ? '10' : '5'
  }
  if (options?.ttl !== undefined) {
    apnsHeaders['apns-expiration'] = String(nowSec + Math.max(0, Math.floor(options.ttl)))
  }
  if (options?.topic !== undefined) {
    apnsHeaders['apns-collapse-id'] = options.topic
  }
  const aps: Record<string, unknown> = {}
  if (opts?.silent) {
    aps['content-available'] = 1
  }
  if (opts?.badge !== undefined && /^\d+$/.test(opts.badge)) {
    aps.badge = Number.parseInt(opts.badge, 10)
  }
  const apns: Record<string, unknown> = {}
  if (Object.keys(apnsHeaders).length > 0) {
    apns.headers = apnsHeaders
  }
  if (Object.keys(aps).length > 0) {
    apns.payload = { aps }
  }
  if (Object.keys(apns).length > 0) {
    message.apns = apns
  }

  return { message }
}

/**
 * Extracts the FCM v1 error code (`UNREGISTERED`, `INVALID_ARGUMENT`, etc.) from an error response body.
 *
 * @param body - Raw response body returned by FCM.
 * @returns Parsed FCM error code and message when present.
 */
function parseFcmError(body: string): { code?: string; status?: string; message?: string } {
  try {
    const parsed = JSON.parse(body) as {
      error?: {
        message?: string
        status?: string
        details?: Array<{ errorCode?: string }>
      }
    }
    const detailCode = parsed.error?.details?.find(
      (d) => typeof d.errorCode === 'string',
    )?.errorCode
    return {
      code: detailCode,
      status: parsed.error?.status,
      message: parsed.error?.message,
    }
  } catch (_error) {
    // Non-JSON upstream error body (e.g. HTML gateway error) — fall back to HTTP status.
    return {}
  }
}

/**
 * Firebase Cloud Messaging HTTP v1 implementation of `NativePushProvider`.
 */
class FcmPushProvider implements FcmPushNotificationProvider {
  readonly platform = 'fcm' as const

  private creds: ResolvedCredentials | undefined
  private tokenCache: CachedToken | undefined
  private inFlightToken: Promise<string> | undefined

  /**
   * Creates an FCM push provider, optionally pre-configured with explicit credentials.
   *
   * @param initialConfig - Optional initial credentials or fetch override.
   */
  constructor(initialConfig?: FcmConfig) {
    if (initialConfig) {
      this.configure(initialConfig)
    }
  }

  /**
   * Configures Firebase service account credentials explicitly or from environment variables.
   *
   * @param config - Optional FCM configuration overriding env vars.
   */
  configure(config?: FcmConfig): void {
    const resolved = resolveCredentials(config)
    this.tokenCache = undefined
    this.inFlightToken = undefined
    if (resolved) {
      this.creds = resolved
    } else {
      this.creds = undefined
      logger.warn(
        'FCM push notifications disabled: set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY',
      )
    }
  }

  /**
   * Clears the cached OAuth2 access token so the next send mints a fresh token.
   */
  clearTokenCache(): void {
    this.tokenCache = undefined
    this.inFlightToken = undefined
  }

  /**
   * Returns configured credentials, lazily loading from environment variables on first send.
   *
   * @returns Resolved Firebase service-account credentials.
   */
  private requireCredentials(): ResolvedCredentials {
    if (!this.creds) {
      this.configure()
    }
    if (!this.creds) {
      throw new Error(
        'FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.',
      )
    }
    return this.creds
  }

  /**
   * Returns a cached OAuth2 access token or exchanges a freshly signed RS256 JWT assertion.
   *
   * @param creds - Resolved Firebase service-account credentials.
   * @returns A valid OAuth2 bearer access token for the FCM scope.
   */
  private async getAccessToken(creds: ResolvedCredentials): Promise<string> {
    if (this.tokenCache && Date.now() < this.tokenCache.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
      return this.tokenCache.accessToken
    }
    if (this.inFlightToken) {
      return this.inFlightToken
    }

    const request = (async () => {
      const assertion = buildServiceAccountJwt(creds)
      const response = await creds.fetchFn(creds.tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      })

      const body = await response.text()
      if (!response.ok) {
        throw new FcmPushError(
          `FCM OAuth2 token exchange failed (${response.status}): ${body}`,
          response.status,
          body,
        )
      }

      const data = JSON.parse(body) as { access_token?: string; expires_in?: number }
      if (!data.access_token) {
        throw new FcmPushError(
          'FCM OAuth2 token response missing access_token.',
          response.status,
          body,
        )
      }
      const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 3600
      this.tokenCache = {
        accessToken: data.access_token,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      }
      return data.access_token
    })()

    this.inFlightToken = request
    try {
      return await request
    } finally {
      if (this.inFlightToken === request) {
        this.inFlightToken = undefined
      }
    }
  }

  /**
   * Sends a push notification to a single FCM device registration token.
   *
   * @param token - The FCM device registration token.
   * @param payload - The notification payload with title and optional options.
   * @param options - Optional delivery settings (`ttl`, `urgency`, `topic`).
   * @returns The FCM HTTP v1 response status, headers, and body.
   */
  async send(
    token: string,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendResult> {
    const creds = this.requireCredentials()

    try {
      const accessToken = await this.getAccessToken(creds)
      const url = `${creds.endpointBaseUrl}/v1/projects/${encodeURIComponent(creds.projectId)}/messages:send`
      const response = await creds.fetchFn(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildFcmMessage(token, payload, options)),
      })

      const body = await response.text()
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key] = value
      })

      if (!response.ok) {
        if (response.status === 401) {
          this.tokenCache = undefined
        }
        const parsed = parseFcmError(body)
        const isGone =
          parsed.code === 'UNREGISTERED' ||
          parsed.status === 'NOT_FOUND' ||
          response.status === 404 ||
          response.status === 410
        const statusCode = isGone ? 410 : response.status
        const fcmError = new FcmPushError(
          parsed.message
            ? `FCM send failed (${parsed.code ?? response.status}): ${parsed.message}`
            : `FCM send failed with status ${response.status}`,
          statusCode,
          body,
          parsed.code ?? parsed.status,
        )
        throw fcmError
      }

      return { statusCode: response.status, headers, body }
    } catch (error) {
      trackBondFailure({ bond: 'push-notifications-fcm', operation: 'send', error })
      logger.error('FCM push send error:', error)
      throw error
    }
  }

  /**
   * Sends a push notification to multiple FCM registration tokens in parallel.
   *
   * @param tokens - Target FCM device registration tokens.
   * @param payload - The notification payload to deliver.
   * @param options - Optional delivery settings applied to every message.
   * @returns One entry per token with either `result` or `error`.
   */
  async sendMany(
    tokens: string[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<NativeSendManyResult[]> {
    const results = await Promise.allSettled(
      tokens.map((token) => this.send(token, payload, options)),
    )

    return results.map((outcome, index) => ({
      token: tokens[index],
      result: outcome.status === 'fulfilled' ? outcome.value : undefined,
      error:
        outcome.status === 'rejected'
          ? outcome.reason instanceof Error
            ? outcome.reason
            : new Error(String(outcome.reason))
          : undefined,
    }))
  }
}

/**
 * Creates a new Firebase Cloud Messaging HTTP v1 `NativePushProvider`.
 *
 * @param config - Optional explicit credentials or fetch override.
 * @returns An `FcmPushNotificationProvider` instance.
 */
export function createProvider(config?: FcmConfig): FcmPushNotificationProvider {
  return new FcmPushProvider(config)
}

let _instance: FcmPushNotificationProvider | undefined

/**
 * Lazily-initialized Firebase Cloud Messaging HTTP v1 push provider.
 * Created on first property access via a `Proxy` so no work is done at import time.
 */
export const provider: FcmPushNotificationProvider = new Proxy({} as FcmPushNotificationProvider, {
  get(_, prop, receiver) {
    if (!_instance) _instance = createProvider()
    return Reflect.get(_instance, prop, receiver)
  },
  set(_, prop, value) {
    if (!_instance) _instance = createProvider()
    return Reflect.set(_instance, prop, value)
  },
})
