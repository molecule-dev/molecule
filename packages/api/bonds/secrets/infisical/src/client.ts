/**
 * Infisical HTTP client — resolves configuration from options and the
 * environment on every call, authenticates (Universal Auth with a cached,
 * self-renewing access token, or a direct bearer token) and sends single
 * requests with a deadline and no redirects.
 *
 * Internal to this package: the barrel does not re-export it.
 *
 * @see https://infisical.com/docs/api-reference/overview/introduction
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so
// `configNotConfiguredError` carries their description and setup URL even
// when this module is imported directly (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { INFISICAL_DEFAULT_BASE_URL } from './constants.js'
import { InfisicalApiError } from './errors.js'
import type { InfisicalErrorBody, InfisicalProviderOptions } from './types.js'

/** Deadline for one HTTP exchange, covering the response headers AND body. */
const REQUEST_TIMEOUT_MS = 10_000

/** Renew a Universal Auth token this long before it expires (at most half its lifetime). */
const TOKEN_RENEW_MARGIN_MS = 60_000

/** Universal Auth login path, relative to the API base URL. */
const LOGIN_PATH = '/v1/auth/universal-auth/login'

/** The longest Infisical error reason kept in an error message. */
const MAX_REASON_LENGTH = 500

/** What `configNotConfiguredError` reports as disabled. */
const CAPABILITY = 'Infisical secret access'

const INVALID_BASE_URL =
  'INFISICAL_BASE_URL must be an absolute http(s) URL without credentials, query or fragment, such as https://eu.infisical.com/api.'

/** How requests authenticate. */
export type InfisicalAuth =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'universal'; readonly clientId: string; readonly clientSecret: string }

/** Configuration resolved for one provider operation. */
export interface ResolvedInfisicalConfig {
  /** API base URL without a trailing slash. */
  readonly baseUrl: string
  /** Project ID (sent as `workspaceId`). */
  readonly projectId: string
  /** Environment slug. */
  readonly environment: string
  /** Folder path, starting with `/`. */
  readonly secretPath: string
  /** How requests authenticate. */
  readonly auth: InfisicalAuth
}

/** One API request, relative to the base URL. */
export interface InfisicalRequest {
  /** HTTP method. */
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** Path below the base URL, such as `/v3/secrets/raw`. */
  readonly path: string
  /** Query parameters. */
  readonly query?: Readonly<Record<string, string>>
  /** JSON request body. */
  readonly body?: Readonly<Record<string, unknown>>
  /** Return the parsed JSON reply; otherwise the reply body is discarded. */
  readonly readBody?: boolean
}

/** Sends authenticated requests, holding one provider's Universal Auth token cache. */
export interface InfisicalClient {
  /**
   * Sends one authenticated request. A Universal Auth token that Infisical
   * rejects with 401 is renewed once and the request retried.
   * @param config - Configuration resolved for this operation.
   * @param request - The request to send.
   * @returns The parsed JSON reply when `readBody` is set (`undefined` for a
   *   non-JSON body), otherwise `undefined`.
   */
  send(config: ResolvedInfisicalConfig, request: InfisicalRequest): Promise<unknown>
}

/**
 * Whether a value is a JSON object (not `null`, not an array).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Trims a configured value, treating an empty string as unset.
 * @param value - The raw option or environment value.
 * @returns The trimmed value, or `undefined` when blank.
 */
const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Resolves one setting from its option, else its environment variable (read now).
 * @param option - The explicit option value.
 * @param envKey - The environment variable to fall back to.
 * @returns The resolved value, or `undefined` when neither is set.
 */
const setting = (option: string | undefined, envKey: string): string | undefined =>
  clean(option) ?? clean(process.env[envKey])

/**
 * A stable digest of credential-bearing values, so caches can be keyed by
 * identity without holding another plain copy of a secret.
 * @param parts - The values to fingerprint.
 * @returns A hex SHA-256 digest.
 */
const fingerprint = (...parts: string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/**
 * Normalizes an Infisical API base URL: trailing slashes are dropped and a bare
 * origin (`https://eu.infisical.com`) gets the `/api` prefix every Infisical
 * deployment serves its REST API under.
 * @param raw - The configured value, or `undefined` for the default.
 * @returns The base URL without a trailing slash.
 * @throws {TypeError} When the value is not an absolute http(s) URL free of credentials, query and fragment.
 */
export function resolveBaseUrl(raw: string | undefined): string {
  const value = clean(raw) ?? INFISICAL_DEFAULT_BASE_URL
  // The value is never echoed back: a mistyped URL may hold credentials.
  if (!URL.canParse(value)) throw new TypeError(INVALID_BASE_URL)
  const url = new URL(value)
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(INVALID_BASE_URL)
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path || '/api'}`
}

/**
 * Chooses how to authenticate: an explicit `token` option, then Universal Auth
 * when a client ID and secret both resolve, then `INFISICAL_TOKEN`.
 * @param options - Provider options.
 * @returns The authentication to use.
 * @throws {Error} A `configNotConfiguredError` naming the missing client credential.
 */
function resolveAuth(options: InfisicalProviderOptions): InfisicalAuth {
  const explicitToken = clean(options.token)
  if (explicitToken) return { kind: 'token', token: explicitToken }
  const clientId = setting(options.clientId, 'INFISICAL_CLIENT_ID')
  const clientSecret = setting(options.clientSecret, 'INFISICAL_CLIENT_SECRET')
  if (clientId && clientSecret) return { kind: 'universal', clientId, clientSecret }
  const envToken = clean(process.env.INFISICAL_TOKEN)
  if (envToken) return { kind: 'token', token: envToken }
  throw configNotConfiguredError(
    clientId ? 'INFISICAL_CLIENT_SECRET' : 'INFISICAL_CLIENT_ID',
    CAPABILITY,
  )
}

/**
 * Resolves the configuration for one operation from options and the current
 * environment. Called on every operation — nothing is captured at import time.
 * @param options - Provider options; unset fields fall back to `INFISICAL_*` env vars.
 * @returns The resolved configuration.
 * @throws {Error} A `configNotConfiguredError` for a missing project, environment or credential.
 * @throws {TypeError} For an invalid base URL or secret path.
 */
export function resolveConfig(options: InfisicalProviderOptions): ResolvedInfisicalConfig {
  const baseUrl = resolveBaseUrl(setting(options.baseUrl, 'INFISICAL_BASE_URL'))
  const projectId = setting(options.projectId, 'INFISICAL_PROJECT_ID')
  if (!projectId) throw configNotConfiguredError('INFISICAL_PROJECT_ID', CAPABILITY)
  const environment = setting(options.environment, 'INFISICAL_ENVIRONMENT')
  if (!environment) throw configNotConfiguredError('INFISICAL_ENVIRONMENT', CAPABILITY)
  const secretPath = clean(options.secretPath) ?? '/'
  if (!secretPath.startsWith('/')) {
    throw new TypeError(`Infisical secretPath must start with "/" (got "${secretPath}").`)
  }
  return { baseUrl, projectId, environment, secretPath, auth: resolveAuth(options) }
}

/**
 * Identifies the secret set a configuration reads — base URL, project,
 * environment, folder and credential — so a cache filled under one
 * configuration is never served under another.
 * @param config - The resolved configuration.
 * @returns An opaque cache key.
 */
export function configScope(config: ResolvedInfisicalConfig): string {
  const identity =
    config.auth.kind === 'token'
      ? ['token', config.auth.token]
      : ['universal', config.auth.clientId, config.auth.clientSecret]
  return fingerprint(
    config.baseUrl,
    config.projectId,
    config.environment,
    config.secretPath,
    ...identity,
  )
}

/**
 * Builds the error for an exchange that failed before a usable reply. The
 * underlying error's MESSAGE is withheld — fetch quotes a malformed header
 * value, i.e. the Authorization credential, and loggers print a `cause` chain —
 * so the cause keeps only its credential-free parts: the error name and a
 * system error code such as `ECONNREFUSED`.
 * @param what - What failed, completing "Infisical …" (`network request failed`).
 * @param error - The thrown value.
 * @returns The error to throw.
 */
function exchangeFailure(what: string, error: unknown): Error {
  const name = error instanceof Error ? error.name : typeof error
  const rawCode = error instanceof Error && isRecord(error.cause) ? error.cause.code : undefined
  const code =
    typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(rawCode) ? rawCode : undefined
  const reason =
    name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : (code ?? 'network error')
  return new Error(`Infisical ${what} (${reason}).`, { cause: { name, code } })
}

/**
 * Parses a reply body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw reply text.
 * @returns The parsed value, or `undefined`.
 */
function parseJson(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: callers treat a non-JSON body (a proxy's HTML page) as
    // "no structured body", and the raw text is never surfaced.
    return undefined
  }
}

/**
 * Reads Infisical's error reason: a string, or the issue messages of a 422
 * validation failure.
 * @param value - The body's `message` field.
 * @returns The reason, capped, or `undefined`.
 */
function reasonOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.slice(0, MAX_REASON_LENGTH) || undefined
  if (!Array.isArray(value)) return undefined
  const messages = value
    .map((issue) => (isRecord(issue) && typeof issue.message === 'string' ? issue.message : ''))
    .filter(Boolean)
  return messages.length > 0 ? messages.join('; ').slice(0, MAX_REASON_LENGTH) : undefined
}

/**
 * Narrows a parsed error reply to Infisical's `{ statusCode, message, error, reqId }` shape.
 * @param parsed - The parsed reply body.
 * @returns The error body, or `undefined` when the reply was not a JSON object.
 */
function toErrorBody(parsed: unknown): InfisicalErrorBody | undefined {
  if (!isRecord(parsed)) return undefined
  return {
    statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : undefined,
    message: reasonOf(parsed.message),
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    reqId: typeof parsed.reqId === 'string' ? parsed.reqId : undefined,
  }
}

/**
 * Issues one HTTP exchange with a deadline and without following redirects
 * (a redirect would forward credentials and request bodies to another URL).
 * @param url - Absolute request URL.
 * @param init - Method, headers and body.
 * @returns The response.
 * @throws {Error} A credential-free network failure.
 */
async function exchange(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw exchangeFailure('network request failed', error)
  }
}

/**
 * Reads a reply body as text, still under the exchange's deadline.
 * @param response - The response.
 * @returns The body text.
 * @throws {Error} A credential-free failure when the body cannot be read.
 */
async function readText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch (error) {
    throw exchangeFailure('response could not be read', error)
  }
}

/**
 * Releases a reply body the caller does not need.
 * @param response - The response.
 */
function discard(response: Response): void {
  void response.body?.cancel().catch((_error) => {
    // Intentional: discarding an unused body never changes the outcome.
  })
}

/**
 * Builds the typed error for a non-2xx reply.
 * @param response - The non-2xx response.
 * @returns The error to throw.
 */
async function apiError(response: Response): Promise<InfisicalApiError> {
  return new InfisicalApiError(response.status, toErrorBody(parseJson(await readText(response))))
}

/**
 * Exchanges Universal Auth client credentials for an access token.
 * @param baseUrl - API base URL.
 * @param clientId - Machine identity client ID.
 * @param clientSecret - Machine identity client secret.
 * @returns The token and when to renew it.
 * @throws {InfisicalApiError} When Infisical rejects the login.
 */
async function login(
  baseUrl: string,
  clientId: string,
  clientSecret: string,
): Promise<{ accessToken: string; renewAt: number }> {
  const response = await exchange(`${baseUrl}${LOGIN_PATH}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  })
  if (!response.ok) throw await apiError(response)
  const reply = parseJson(await readText(response))
  if (
    !isRecord(reply) ||
    typeof reply.accessToken !== 'string' ||
    !reply.accessToken ||
    typeof reply.expiresIn !== 'number' ||
    !(reply.expiresIn > 0)
  ) {
    throw new Error('Infisical returned an invalid Universal Auth login response.')
  }
  const lifetimeMs = reply.expiresIn * 1000
  return {
    accessToken: reply.accessToken,
    renewAt: Date.now() + lifetimeMs - Math.min(TOKEN_RENEW_MARGIN_MS, lifetimeMs / 2),
  }
}

/**
 * Builds the absolute URL for a request.
 * @param baseUrl - API base URL.
 * @param request - The request.
 * @returns The URL string.
 */
function urlFor(baseUrl: string, request: InfisicalRequest): string {
  const url = new URL(`${baseUrl}${request.path}`)
  for (const [name, value] of Object.entries(request.query ?? {})) {
    url.searchParams.set(name, value)
  }
  return url.toString()
}

/**
 * Creates a client with its own Universal Auth token cache. Concurrent calls
 * share one login; a token is renewed shortly before it expires, when the
 * credentials or base URL change, and after Infisical rejects it with 401.
 * @returns The client.
 */
export function createInfisicalClient(): InfisicalClient {
  let cached: { identity: string; accessToken: string; renewAt: number } | undefined
  let pending: { identity: string; promise: Promise<string> } | undefined

  /**
   * Returns a usable access token, and whether this call waited for a login
   * (a rejected fresh token is not worth renewing again).
   */
  async function accessToken(
    baseUrl: string,
    auth: Extract<InfisicalAuth, { kind: 'universal' }>,
  ): Promise<{ token: string; fresh: boolean }> {
    const identity = fingerprint(baseUrl, auth.clientId, auth.clientSecret)
    if (cached?.identity === identity && Date.now() < cached.renewAt) {
      return { token: cached.accessToken, fresh: false }
    }
    if (pending?.identity !== identity) {
      const promise: Promise<string> = login(baseUrl, auth.clientId, auth.clientSecret)
        .then((minted) => {
          if (pending?.promise === promise) cached = { identity, ...minted }
          return minted.accessToken
        })
        .finally(() => {
          if (pending?.promise === promise) pending = undefined
        })
      pending = { identity, promise }
    }
    return { token: await pending.promise, fresh: true }
  }

  /** Sends the request once with the given bearer token. */
  function attempt(url: string, request: InfisicalRequest, token: string): Promise<Response> {
    return exchange(url, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(request.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: request.body ? JSON.stringify(request.body) : undefined,
    })
  }

  return {
    async send(config, request) {
      const url = urlFor(config.baseUrl, request)
      let response: Response
      if (config.auth.kind === 'token') {
        response = await attempt(url, request, config.auth.token)
      } else {
        const { token, fresh } = await accessToken(config.baseUrl, config.auth)
        response = await attempt(url, request, token)
        if (response.status === 401 && !fresh) {
          // The cached token was revoked or expired early: renew it once.
          discard(response)
          if (cached?.accessToken === token) cached = undefined
          const renewed = await accessToken(config.baseUrl, config.auth)
          response = await attempt(url, request, renewed.token)
        }
      }
      if (!response.ok) throw await apiError(response)
      if (!request.readBody) {
        discard(response)
        return undefined
      }
      return parseJson(await readText(response))
    },
  }
}
