/**
 * Apple Push Notification service (APNs HTTP/2) native push provider implementation.
 *
 * Uses Node's built-in `node:crypto` (ES256 provider JWT from a `.p8` auth key) and
 * `node:http2` (see `transport.ts`) — zero external SDK dependency. Signed provider tokens
 * are cached for 50 minutes, and dead device tokens (`410`, or `400` with `BadDeviceToken` /
 * `Unregistered` / `DeviceTokenNotForTopic`) are normalized to `statusCode: 410`.
 *
 * @see https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 *
 * @module
 */

import { createPrivateKey, createSign, type KeyObject } from 'node:crypto'

import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type {
  NativeSendManyResult,
  NotificationPayload,
  SendOptions,
  SendResult,
} from '@molecule/api-push-notifications'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { createHttp2Transport } from './transport.js'
import {
  type ApnsConfig,
  type ApnsFetch,
  type ApnsHttp2Transport,
  ApnsPushError,
  type ApnsPushNotificationProvider,
  type ApnsRequest,
} from './types.js'

const logger = getLogger()

/** Apple's production APNs endpoint (App Store, TestFlight and Ad Hoc builds). Override with `APNS_BASE_URL`. */
export const APNS_DEFAULT_BASE_URL = 'https://api.push.apple.com'

/** Apple's sandbox APNs endpoint (development builds run from Xcode). Selected by `APNS_SANDBOX=true`. */
export const APNS_SANDBOX_BASE_URL = 'https://api.sandbox.push.apple.com'

/**
 * How long one signed provider JWT is reused, in milliseconds (50 minutes). Apple rejects a
 * token older than 60 minutes (`ExpiredProviderToken`) and answers
 * `TooManyProviderTokenUpdates` when a provider refreshes more often than every 20 minutes.
 */
export const APNS_TOKEN_TTL_MS = 50 * 60_000

const CAPABILITY = 'APNs push notifications'

interface ResolvedSettings {
  keyId: string
  teamId: string
  privateKey: string
  bundleId: string
  baseUrl: string
}

interface CachedJwt {
  jwt: string
  cacheKey: string
  issuedAtMs: number
}

interface CachedKey {
  raw: string
  key: KeyObject
}

/**
 * Returns the trimmed value, or `undefined` when it is unset or blank.
 *
 * @param value - A config field or environment variable.
 * @returns The trimmed non-empty string, or `undefined`.
 */
const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Reads a required setting from explicit config, then the environment.
 *
 * @param explicit - The value passed to `configure()` / `createProvider()`, if any.
 * @param envKey - The environment variable to fall back to.
 * @returns The configured value.
 * @throws {Error} A `config.notConfigured` (503) error naming `envKey` when neither is set.
 */
function requireSetting(explicit: string | undefined, envKey: string): string {
  const value = nonEmpty(explicit) ?? nonEmpty(process.env[envKey])
  if (!value) {
    throw configNotConfiguredError(envKey, CAPABILITY)
  }
  return value
}

/**
 * Resolves the APNs base URL: explicit `baseUrl`, explicit `sandbox`, `APNS_BASE_URL`,
 * `APNS_SANDBOX`, then the production endpoint.
 *
 * @param config - Optional explicit configuration.
 * @returns The base URL without a trailing slash.
 */
export function resolveApnsBaseUrl(config?: ApnsConfig): string {
  const explicitUrl = nonEmpty(config?.baseUrl)
  if (explicitUrl) return explicitUrl.replace(/\/+$/, '')
  if (config?.sandbox !== undefined) {
    return config.sandbox ? APNS_SANDBOX_BASE_URL : APNS_DEFAULT_BASE_URL
  }
  const envUrl = nonEmpty(process.env.APNS_BASE_URL)
  if (envUrl) return envUrl.replace(/\/+$/, '')
  return /^(1|true|yes|on)$/i.test(process.env.APNS_SANDBOX?.trim() ?? '')
    ? APNS_SANDBOX_BASE_URL
    : APNS_DEFAULT_BASE_URL
}

/**
 * Resolves every setting for one send. Environment variables are read here, on each call,
 * so secrets resolved into `process.env` after import (or rotated) are used immediately.
 *
 * @param config - Optional explicit configuration (wins over env vars).
 * @returns The resolved settings.
 */
function resolveSettings(config?: ApnsConfig): ResolvedSettings {
  return {
    keyId: requireSetting(config?.keyId, 'APNS_KEY_ID'),
    teamId: requireSetting(config?.teamId, 'APNS_TEAM_ID'),
    privateKey: requireSetting(config?.privateKey, 'APNS_PRIVATE_KEY'),
    bundleId: requireSetting(config?.bundleId, 'APNS_BUNDLE_ID'),
    baseUrl: resolveApnsBaseUrl(config),
  }
}

/**
 * Parses an APNs `.p8` auth key given as PEM text (literal `\n` escapes allowed), as the whole
 * `.p8` file base64-encoded, or as the bare base64 PKCS#8 body.
 *
 * @param raw - The key as stored in `APNS_PRIVATE_KEY` or passed to `configure()`.
 * @returns The parsed P-256 private key.
 * @throws {Error} When the value is not a readable P-256 EC private key (the key itself is never echoed).
 */
export function parseApnsPrivateKey(raw: string): KeyObject {
  const text = raw.trim().replace(/\\n/g, '\n')
  let key: KeyObject
  try {
    if (text.includes('-----BEGIN')) {
      key = createPrivateKey(text)
    } else {
      const decoded = Buffer.from(text.replace(/\s+/g, ''), 'base64')
      const decodedText = decoded.toString('utf8')
      key = decodedText.includes('-----BEGIN')
        ? createPrivateKey(decodedText)
        : createPrivateKey({ key: decoded, format: 'der', type: 'pkcs8' })
    }
  } catch (error) {
    throw new Error(
      'APNS_PRIVATE_KEY is not a readable APNs auth key: expected the PEM text of AuthKey_<KeyID>.p8 or that file base64-encoded.',
      { cause: error },
    )
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error(
      'APNS_PRIVATE_KEY must be an APNs auth key (a P-256 EC key from Apple Developer → Keys), not an RSA key or certificate.',
    )
  }
  return key
}

/**
 * Signs an ES256 APNs provider authentication token (JWT) with the `.p8` auth key.
 *
 * @param creds - Key ID (`kid`), Team ID (`iss`) and the private key (parsed or raw).
 * @param nowSec - Issued-at time in epoch seconds (`iat`).
 * @returns The compact JWS string (`header.claims.signature`) for `authorization: bearer <jwt>`.
 */
export function buildApnsJwt(
  creds: { keyId: string; teamId: string; privateKey: KeyObject | string },
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: creds.keyId })).toString(
    'base64url',
  )
  const claims = Buffer.from(JSON.stringify({ iss: creds.teamId, iat: nowSec })).toString(
    'base64url',
  )
  const unsigned = `${header}.${claims}`
  const key =
    typeof creds.privateKey === 'string' ? parseApnsPrivateKey(creds.privateKey) : creds.privateKey
  const signer = createSign('SHA256')
  signer.update(unsigned)
  signer.end()
  const signature = signer.sign({ key, dsaEncoding: 'ieee-p1363' })
  return `${unsigned}.${signature.toString('base64url')}`
}

/**
 * Builds the APNs headers and JSON payload for a Molecule `NotificationPayload`.
 *
 * - visible push: `aps.alert` `{ title, body }`, `sound: 'default'`, numeric `badge`,
 *   `tag` → `thread-id`, `image` → `mutable-content: 1` plus a top-level `image` key for a
 *   Notification Service Extension; `apns-push-type: alert`
 * - `options.silent`: `aps['content-available'] = 1` only, `apns-push-type: background`,
 *   `apns-priority: 5` (Apple rejects priority 10 for background pushes)
 * - `data` entries become top-level custom keys (an `aps` key in `data` is ignored)
 * - `SendOptions`: `urgency` → `apns-priority` (`high` = 10, else 5), `ttl` →
 *   `apns-expiration` (`0` = deliver once, never store), `topic` → `apns-collapse-id`
 *
 * @param payload - Molecule notification payload.
 * @param bundleId - The iOS app bundle ID sent as `apns-topic`.
 * @param options - Optional delivery settings (TTL, urgency, topic).
 * @param nowSec - Current epoch time in seconds (used for `apns-expiration`).
 * @returns The APNs request headers (without `authorization`) and payload object.
 */
export function buildApnsRequest(
  payload: NotificationPayload,
  bundleId: string,
  options?: SendOptions,
  nowSec = Math.floor(Date.now() / 1000),
): ApnsRequest {
  const opts = payload.options
  const silent = opts?.silent === true

  const headers: Record<string, string> = {
    'apns-topic': bundleId,
    'apns-push-type': silent ? 'background' : 'alert',
  }
  if (silent) {
    headers['apns-priority'] = '5'
  } else if (options?.urgency !== undefined) {
    headers['apns-priority'] = options.urgency === 'high' ? '10' : '5'
  }
  if (options?.ttl !== undefined && Number.isFinite(options.ttl)) {
    const ttl = Math.floor(options.ttl)
    headers['apns-expiration'] = ttl > 0 ? String(nowSec + ttl) : '0'
  }
  if (options?.topic) {
    headers['apns-collapse-id'] = options.topic
  }

  const aps: Record<string, unknown> = {}
  const custom: Record<string, unknown> = {}
  if (silent) {
    aps['content-available'] = 1
  } else {
    const alert: Record<string, string> = { title: payload.title }
    if (opts?.body !== undefined) alert.body = opts.body
    aps.alert = alert
    aps.sound = 'default'
    if (opts?.badge !== undefined && /^\d+$/.test(opts.badge)) {
      aps.badge = Number.parseInt(opts.badge, 10)
    }
    if (opts?.tag) aps['thread-id'] = opts.tag
    if (opts?.image) {
      aps['mutable-content'] = 1
      custom.image = opts.image
    }
  }

  for (const [key, value] of Object.entries(opts?.data ?? {})) {
    if (key === 'aps' || value === undefined) continue
    custom[key] = value
  }

  return { headers, payload: { aps, ...custom } }
}

/**
 * Extracts Apple's `reason` and `timestamp` from an APNs error response body.
 *
 * @param body - Raw response body returned by APNs.
 * @returns The parsed reason/timestamp, or an empty object for a non-JSON body.
 */
function parseApnsError(body: string): { reason?: string; timestamp?: number } {
  if (!body.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const record = parsed as Record<string, unknown>
    return {
      reason: typeof record.reason === 'string' ? record.reason : undefined,
      timestamp: typeof record.timestamp === 'number' ? record.timestamp : undefined,
    }
  } catch (_error) {
    // Non-JSON upstream body (e.g. an HTML proxy page) — fall back to the HTTP status.
    return {}
  }
}

/**
 * Apple Push Notification service (HTTP/2 Provider API) implementation of `NativePushProvider`.
 */
class ApnsPushProvider implements ApnsPushNotificationProvider {
  readonly platform = 'apn' as const

  private config: ApnsConfig | undefined
  private jwtCache: CachedJwt | undefined
  private keyCache: CachedKey | undefined
  private transport: ApnsHttp2Transport | undefined

  /**
   * Creates an APNs push provider, optionally pre-configured with explicit settings.
   *
   * @param initialConfig - Optional explicit settings or transport override.
   */
  constructor(initialConfig?: ApnsConfig) {
    this.config = initialConfig
  }

  /**
   * Sets explicit APNs configuration. Unset fields keep falling back to their env vars,
   * which are read on every send. Clears the cached JWT and closes open HTTP/2 sessions.
   *
   * @param config - Optional APNs configuration overriding env vars.
   */
  configure(config?: ApnsConfig): void {
    this.config = config
    this.jwtCache = undefined
    this.keyCache = undefined
    this.close()
  }

  /**
   * Drops the cached provider JWT so the next send signs a fresh one.
   */
  clearTokenCache(): void {
    this.jwtCache = undefined
  }

  /**
   * Closes the default HTTP/2 sessions; the next send reconnects.
   */
  close(): void {
    this.transport?.close()
    this.transport = undefined
  }

  /**
   * Returns the configured transport, creating the pooled HTTP/2 transport on first use.
   *
   * @returns The `fetch`-shaped transport used for APNs requests.
   */
  private resolveFetch(): ApnsFetch {
    if (this.config?.fetch) return this.config.fetch
    if (!this.transport) {
      this.transport = createHttp2Transport({ requestTimeoutMs: this.config?.requestTimeoutMs })
    }
    return this.transport.fetch
  }

  /**
   * Returns the cached provider JWT, or signs a new one when it is older than
   * {@link APNS_TOKEN_TTL_MS} or the key ID / Team ID / key changed.
   *
   * @param settings - The resolved settings for this send.
   * @returns A valid ES256 provider JWT.
   */
  private getProviderToken(settings: ResolvedSettings): string {
    const cacheKey = `${settings.keyId}\n${settings.teamId}\n${settings.privateKey}`
    const nowMs = Date.now()
    if (
      this.jwtCache &&
      this.jwtCache.cacheKey === cacheKey &&
      nowMs - this.jwtCache.issuedAtMs < APNS_TOKEN_TTL_MS
    ) {
      return this.jwtCache.jwt
    }
    if (this.keyCache?.raw !== settings.privateKey) {
      this.keyCache = { raw: settings.privateKey, key: parseApnsPrivateKey(settings.privateKey) }
    }
    const jwt = buildApnsJwt(
      { keyId: settings.keyId, teamId: settings.teamId, privateKey: this.keyCache.key },
      Math.floor(nowMs / 1000),
    )
    this.jwtCache = { jwt, cacheKey, issuedAtMs: nowMs }
    return jwt
  }

  /**
   * Sends a push notification to a single APNs device token.
   *
   * @param token - The hex APNs device token.
   * @param payload - The notification payload with title and optional options.
   * @param options - Optional delivery settings (`ttl`, `urgency`, `topic`).
   * @returns The APNs response status, headers (including `apns-id`), and body.
   */
  async send(
    token: string,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendResult> {
    const settings = resolveSettings(this.config)
    const jwt = this.getProviderToken(settings)
    const fetchFn = this.resolveFetch()
    const request = buildApnsRequest(payload, settings.bundleId, options)
    const url = `${settings.baseUrl}/3/device/${encodeURIComponent(token)}`
    const requestBody = JSON.stringify(request.payload)

    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: {
          authorization: `bearer ${jwt}`,
          'content-type': 'application/json',
          ...request.headers,
        },
        body: requestBody,
      })

      const body = await response.text()
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key] = value
      })

      if (!response.ok) {
        const parsed = parseApnsError(body)
        if (
          response.status === 403 &&
          parsed.reason === 'ExpiredProviderToken' &&
          this.jwtCache?.jwt === jwt
        ) {
          this.jwtCache = undefined
        }
        throw new ApnsPushError(response.status, body, parsed.reason, parsed.timestamp)
      }

      return { statusCode: response.status, headers, body }
    } catch (error) {
      trackBondFailure({
        bond: 'push-notifications-apns',
        operation: 'send',
        error,
        detail:
          error instanceof ApnsPushError
            ? `HTTP ${error.status}${error.code ? ` ${error.code}` : ''}`
            : undefined,
      })
      logger.error('APNs push send error:', error)
      throw error
    }
  }

  /**
   * Sends a push notification to multiple APNs device tokens in parallel over one HTTP/2 session.
   *
   * @param tokens - Target APNs device tokens.
   * @param payload - The notification payload to deliver.
   * @param options - Optional delivery settings applied to every message.
   * @returns One entry per token (input order) with either `result` or `error`.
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
 * Creates a new Apple Push Notification service (APNs HTTP/2) `NativePushProvider`.
 *
 * @param config - Optional explicit settings or transport override.
 * @returns An `ApnsPushNotificationProvider` instance.
 */
export function createProvider(config?: ApnsConfig): ApnsPushNotificationProvider {
  return new ApnsPushProvider(config)
}

let _instance: ApnsPushNotificationProvider | undefined

/**
 * Lazily-initialized APNs push provider reading `APNS_*` env vars on every send.
 * Created on first property access via a `Proxy` so no work is done at import time.
 */
export const provider: ApnsPushNotificationProvider = new Proxy(
  {} as ApnsPushNotificationProvider,
  {
    get(_, prop, receiver) {
      if (!_instance) _instance = createProvider()
      return Reflect.get(_instance, prop, receiver)
    },
    set(_, prop, value) {
      if (!_instance) _instance = createProvider()
      return Reflect.set(_instance, prop, value)
    },
  },
)
