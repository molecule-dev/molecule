/**
 * LaunchDarkly HTTP client — thin `fetch` wrappers around the server-side SDK
 * polling endpoint (`GET /sdk/latest-all`) and the REST API v2 flag routes.
 *
 * Configuration is resolved on each call, never at import time, and every
 * failure (a missing secret, a network error, a response this bond cannot
 * use) is reported with `trackBondFailure` before it is thrown.
 *
 * Internal — not part of the package's public API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when this module is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { LAUNCHDARKLY_DEFAULT_API_BASE_URL, LAUNCHDARKLY_DEFAULT_BASE_URL } from './constants.js'
import { LaunchDarklyApiError } from './errors.js'
import type { LaunchDarklyErrorBody, LaunchDarklyFlagConfig } from './types.js'
import type { ApiFlag, SdkFlag, SdkPayload, SdkSegment, SemanticInstruction } from './wire.js'

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'feature-flags-launchdarkly'

/** The REST API version every management request pins (`LD-API-Version`). */
const API_VERSION = '20240415'

/** The content type that makes a flag `PATCH` a semantic patch. */
const SEMANTIC_PATCH = 'application/json; domain-model=launchdarkly.semanticpatch'

/** How long one request may take when the config sets no `requestTimeoutMs`. */
const DEFAULT_TIMEOUT_MS = 5_000

/** How many flags one page of the flag list asks for. */
const PAGE_SIZE = 100

/** The most pages one flag listing reads before it gives up. */
const MAX_PAGES = 1_000

/** What a request to the SDK polling endpoint needs. */
export interface SdkSettings {
  /** The environment's server-side SDK key. */
  sdkKey: string
  /** Origin of the polling endpoint, without a trailing slash. */
  baseUrl: string
  /** Request timeout in milliseconds. */
  timeoutMs: number
}

/** What a request to the REST API needs. */
export interface ApiSettings {
  /** The API access token. */
  apiKey: string
  /** Key of the project that holds the flags. */
  projectKey: string
  /** Key of the environment that is managed. */
  environmentKey: string
  /** Origin of the REST API, without a trailing slash. */
  baseUrl: string
  /** Request timeout in milliseconds. */
  timeoutMs: number
}

/** The environment's flag payload as of one poll of the SDK endpoint. */
export interface SdkPollResult {
  /** The flags and segments. */
  payload: SdkPayload
  /** The payload's entity tag, to send as `If-None-Match` next time. */
  etag: string | undefined
}

/** A LaunchDarkly response, read to the end. */
interface ApiResponse {
  /** The HTTP status. */
  status: number
  /** Whether the status is 2xx. */
  ok: boolean
  /** The raw body. */
  text: string
  /** The body parsed as JSON, or `undefined` when it is empty or not JSON. */
  parsed: unknown
  /** The `ETag` response header, when there is one. */
  etag: string | undefined
}

/** One REST API call. */
interface ApiCall {
  /** The HTTP method. */
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** The path below the API origin. */
  path: string
  /** Query parameters. */
  query?: Record<string, string>
  /** The JSON body. */
  body?: unknown
  /** The body's content type, when it is not plain JSON. */
  contentType?: string
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to LaunchDarkly's `{ code, message, id }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): LaunchDarklyErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
    message: typeof parsed.message === 'string' ? parsed.message : undefined,
    id: typeof parsed.id === 'string' ? parsed.id : undefined,
  }
}

/**
 * Names a failure's class for telemetry: stable per class, and free of
 * request content and secrets.
 *
 * @param error - The thrown value.
 * @returns The class name.
 */
const failureName = (error: unknown): string => {
  if (error instanceof LaunchDarklyApiError) return `LaunchDarklyHttp${error.status}`
  if (isRecord(error) && error.errorKey === 'config.notConfigured') return 'LaunchDarklyConfigError'
  if (isRecord(error) && error.name === 'TimeoutError') return 'LaunchDarklyTimeout'
  return 'LaunchDarklyNetworkError'
}

/**
 * Reports a failed LaunchDarkly operation to error telemetry.
 *
 * @param operation - What the bond was doing (`poll`, `getFlag`, `updateFlag`, …).
 * @param error - The thrown value.
 */
const reportFailure = (operation: string, error: unknown): void => {
  const code = error instanceof LaunchDarklyApiError ? error.code : undefined
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name: failureName(error) },
    ...(code ? { detail: code } : {}),
  })
}

/**
 * Runs one LaunchDarkly operation, reporting its failure before rethrowing.
 *
 * @param operation - What the bond is doing, for telemetry.
 * @param run - The operation.
 * @returns What the operation returns.
 */
const tracked = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    reportFailure(operation, error)
    throw error
  }
}

/**
 * Reads one setting: the config value when given, else the environment
 * variable as it is NOW (late secrets resolution is honored).
 *
 * @param configured - The value from the provider config.
 * @param variable - The environment variable's name.
 * @returns The value, or `undefined` when neither is set.
 */
const setting = (configured: string | undefined, variable: string): string | undefined =>
  configured || process.env[variable] || undefined

/**
 * Reads a setting that the operation cannot run without.
 *
 * @param configured - The value from the provider config.
 * @param variable - The environment variable's name.
 * @param capability - What is disabled without it, for the error message.
 * @param operation - What the bond is doing, for telemetry.
 * @returns The value.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`) naming the variable.
 */
const requiredSetting = (
  configured: string | undefined,
  variable: string,
  capability: string,
  operation: string,
): string => {
  const value = setting(configured, variable)
  if (value) return value
  const error = configNotConfiguredError(variable, capability)
  reportFailure(operation, error)
  throw error
}

/**
 * Reads the request timeout.
 *
 * @param config - The provider config.
 * @returns The configured timeout when it is a positive number, else the default.
 */
const timeoutOf = (config: LaunchDarklyFlagConfig | undefined): number => {
  const timeout = config?.requestTimeoutMs
  return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
    ? timeout
    : DEFAULT_TIMEOUT_MS
}

/**
 * Removes trailing slashes from an origin.
 *
 * @param url - The configured base URL.
 * @returns The URL without a trailing slash.
 */
const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, '')

/**
 * Resolves what flag evaluation needs to poll LaunchDarkly.
 *
 * @param config - The provider config.
 * @returns The SDK key, polling origin and timeout.
 * @throws {Error} A tagged config-missing error when `LAUNCHDARKLY_SDK_KEY` is not set.
 */
export const resolveSdkSettings = (config: LaunchDarklyFlagConfig | undefined): SdkSettings => ({
  sdkKey: requiredSetting(
    config?.sdkKey,
    'LAUNCHDARKLY_SDK_KEY',
    'feature flag evaluation',
    'poll',
  ),
  baseUrl: withoutTrailingSlash(
    setting(config?.baseUrl, 'LAUNCHDARKLY_BASE_URL') ?? LAUNCHDARKLY_DEFAULT_BASE_URL,
  ),
  timeoutMs: timeoutOf(config),
})

/**
 * Resolves what flag management needs to call the REST API.
 *
 * @param config - The provider config.
 * @param operation - What the bond is doing, for telemetry.
 * @returns The API token, project key, environment key, API origin and timeout.
 * @throws {Error} A tagged config-missing error naming the first of `LAUNCHDARKLY_API_KEY`, `LAUNCHDARKLY_PROJECT_KEY` and `LAUNCHDARKLY_ENV_KEY` that is not set.
 */
export const resolveApiSettings = (
  config: LaunchDarklyFlagConfig | undefined,
  operation: string,
): ApiSettings => {
  const capability = 'feature flag management'
  return {
    apiKey: requiredSetting(config?.apiKey, 'LAUNCHDARKLY_API_KEY', capability, operation),
    projectKey: requiredSetting(
      config?.projectKey,
      'LAUNCHDARKLY_PROJECT_KEY',
      capability,
      operation,
    ),
    environmentKey: requiredSetting(
      config?.environmentKey,
      'LAUNCHDARKLY_ENV_KEY',
      capability,
      operation,
    ),
    baseUrl: withoutTrailingSlash(
      setting(config?.apiBaseUrl, 'LAUNCHDARKLY_API_BASE_URL') ?? LAUNCHDARKLY_DEFAULT_API_BASE_URL,
    ),
    timeoutMs: timeoutOf(config),
  }
}

/**
 * Sends one request and reads the whole response.
 *
 * @param url - The absolute URL.
 * @param init - Method, headers and body.
 * @param timeoutMs - How long the request may take.
 * @returns The response.
 */
const send = async (url: string, init: RequestInit, timeoutMs: number): Promise<ApiResponse> => {
  const response = await fetch(url, {
    ...init,
    // The Authorization header must never follow a redirect to another host.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  return {
    status: response.status,
    ok: response.ok,
    text,
    parsed: parseJson(text),
    etag: response.headers.get('etag') ?? undefined,
  }
}

/**
 * Builds the error for a response this bond cannot use.
 *
 * @param response - The response.
 * @returns The error: LaunchDarkly's own for a non-2xx, `invalid_response` for a 2xx that is not the expected JSON.
 */
const unusable = (response: ApiResponse): LaunchDarklyApiError =>
  new LaunchDarklyApiError(
    response.status,
    response.ok
      ? { code: 'invalid_response', message: 'The response body is not the expected JSON object' }
      : toErrorBody(response.parsed),
    response.text,
  )

/**
 * Polls the SDK endpoint for the environment's flags and segments.
 *
 * @param settings - The resolved SDK settings.
 * @param held - The payload already held; its entity tag makes the request conditional (`If-None-Match`).
 * @returns The current payload and its entity tag — the held payload itself when LaunchDarkly answers 304 Not Modified.
 * @throws {LaunchDarklyApiError} When LaunchDarkly answers with anything but a payload or a 304.
 */
export const fetchSdkPayload = (
  settings: SdkSettings,
  held?: SdkPollResult,
): Promise<SdkPollResult> =>
  tracked('poll', async () => {
    const etag = held?.etag
    const response = await send(
      `${settings.baseUrl}/sdk/latest-all`,
      {
        method: 'GET',
        headers: {
          // LaunchDarkly takes the bare key: no `Bearer` prefix.
          Authorization: settings.sdkKey,
          Accept: 'application/json',
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
      },
      settings.timeoutMs,
    )
    if (response.status === 304 && held && etag) {
      return { payload: held.payload, etag: response.etag ?? etag }
    }
    const parsed = response.parsed
    if (!response.ok || !isRecord(parsed) || !isRecord(parsed.flags)) throw unusable(response)
    return {
      etag: response.etag,
      payload: {
        flags: parsed.flags as Record<string, SdkFlag>,
        segments: isRecord(parsed.segments) ? (parsed.segments as Record<string, SdkSegment>) : {},
      },
    }
  })

/**
 * Calls the REST API.
 *
 * @param settings - The resolved API settings.
 * @param call - The method, path, query and body.
 * @returns The response, whatever its status.
 */
const callApi = (settings: ApiSettings, call: ApiCall): Promise<ApiResponse> => {
  const url = new URL(`${settings.baseUrl}${call.path}`)
  for (const [name, value] of Object.entries(call.query ?? {})) url.searchParams.set(name, value)
  return send(
    url.toString(),
    {
      method: call.method,
      headers: {
        // LaunchDarkly takes the bare token: no `Bearer` prefix.
        Authorization: settings.apiKey,
        Accept: 'application/json',
        'LD-API-Version': API_VERSION,
        ...(call.body === undefined
          ? {}
          : { 'Content-Type': call.contentType ?? 'application/json' }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    },
    settings.timeoutMs,
  )
}

/**
 * Builds the path of the project's flag collection, or of one flag in it.
 *
 * @param settings - The resolved API settings.
 * @param flagKey - The flag key, for one flag.
 * @returns The path below the API origin.
 */
const flagsPath = (settings: ApiSettings, flagKey?: string): string =>
  `/api/v2/flags/${encodeURIComponent(settings.projectKey)}` +
  (flagKey === undefined ? '' : `/${encodeURIComponent(flagKey)}`)

/**
 * Gets one flag with its configuration in the managed environment.
 *
 * @param settings - The resolved API settings.
 * @param flagKey - The flag key.
 * @returns The flag, or `null` when LaunchDarkly has none by that key (404).
 * @throws {LaunchDarklyApiError} On any other non-2xx response.
 */
export const getApiFlag = (settings: ApiSettings, flagKey: string): Promise<ApiFlag | null> =>
  tracked('getFlag', async () => {
    const response = await callApi(settings, {
      method: 'GET',
      path: flagsPath(settings, flagKey),
      query: { env: settings.environmentKey },
    })
    if (response.status === 404) return null
    if (!response.ok || !isRecord(response.parsed)) throw unusable(response)
    return response.parsed as ApiFlag
  })

/**
 * Lists every unarchived flag of the project, with its configuration in the
 * managed environment, reading as many pages as LaunchDarkly has.
 *
 * @param settings - The resolved API settings.
 * @returns The flags, sorted by key.
 * @throws {LaunchDarklyApiError} On a non-2xx response.
 * @throws {Error} When the listing does not end within the page limit.
 */
export const listApiFlags = async (settings: ApiSettings): Promise<ApiFlag[]> => {
  const flags: ApiFlag[] = []
  let offset = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const { items, total } = await tracked('listFlags', async () => {
      const response = await callApi(settings, {
        method: 'GET',
        path: flagsPath(settings),
        query: {
          env: settings.environmentKey,
          // Without `summary=0` the environment carries no rules or fallthrough.
          summary: '0',
          sort: 'key',
          limit: String(PAGE_SIZE),
          offset: String(offset),
        },
      })
      const parsed = response.parsed
      if (!response.ok || !isRecord(parsed)) throw unusable(response)
      return {
        items: Array.isArray(parsed.items) ? (parsed.items as unknown[]) : [],
        total: typeof parsed.totalCount === 'number' ? parsed.totalCount : undefined,
      }
    })
    for (const item of items) {
      if (isRecord(item)) flags.push(item as ApiFlag)
    }
    offset += items.length
    if (items.length === 0 || (total !== undefined && offset >= total)) return flags
  }
  throw new Error(
    `LaunchDarkly's flag list did not end after ${MAX_PAGES} pages of ${PAGE_SIZE} flags`,
  )
}

/**
 * Creates a flag in the project.
 *
 * @param settings - The resolved API settings.
 * @param body - The flag to create.
 * @throws {LaunchDarklyApiError} On a non-2xx response (409 when the key is taken).
 */
export const createApiFlag = (
  settings: ApiSettings,
  body: Record<string, unknown>,
): Promise<void> =>
  tracked('createFlag', async () => {
    const response = await callApi(settings, { method: 'POST', path: flagsPath(settings), body })
    if (!response.ok) throw unusable(response)
  })

/**
 * Applies semantic patch instructions to a flag in the managed environment.
 * LaunchDarkly applies all of them or none.
 *
 * @param settings - The resolved API settings.
 * @param flagKey - The flag key.
 * @param instructions - The instructions.
 * @returns The flag after the patch.
 * @throws {LaunchDarklyApiError} On a non-2xx response.
 */
export const patchApiFlag = (
  settings: ApiSettings,
  flagKey: string,
  instructions: SemanticInstruction[],
): Promise<ApiFlag> =>
  tracked('updateFlag', async () => {
    const response = await callApi(settings, {
      method: 'PATCH',
      path: flagsPath(settings, flagKey),
      contentType: SEMANTIC_PATCH,
      body: { environmentKey: settings.environmentKey, instructions },
    })
    if (!response.ok || !isRecord(response.parsed)) throw unusable(response)
    return response.parsed as ApiFlag
  })

/**
 * Deletes a flag — in every environment of the project.
 *
 * @param settings - The resolved API settings.
 * @param flagKey - The flag key.
 * @throws {LaunchDarklyApiError} On a non-2xx response (404 when there is no such flag).
 */
export const deleteApiFlag = (settings: ApiSettings, flagKey: string): Promise<void> =>
  tracked('deleteFlag', async () => {
    const response = await callApi(settings, {
      method: 'DELETE',
      path: flagsPath(settings, flagKey),
    })
    if (!response.ok) throw unusable(response)
  })
