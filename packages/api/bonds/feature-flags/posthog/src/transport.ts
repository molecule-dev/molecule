/**
 * PostHog HTTP client — a thin `fetch` wrapper around the flag evaluation
 * endpoint (`POST /flags/?v=2`) and the feature flag REST API
 * (`/api/projects/:project_id/feature_flags/`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  PostHogClient,
  PostHogConditionGroup,
  PostHogErrorBody,
  PostHogEvaluationRequest,
  PostHogEvaluationResult,
  PostHogFlagDefinition,
  PostHogFlagEvaluation,
  PostHogFlagFilters,
  PostHogFlagWrite,
  PostHogProjectOptions,
  PostHogPropertyFilter,
} from './types.js'

/**
 * PostHog Cloud US origin for public endpoints (flag evaluation). Override
 * with `POSTHOG_BASE_URL`, or with `POSTHOG_HOST` for EU Cloud
 * (`https://eu.i.posthog.com`) and self-hosted instances.
 */
export const POSTHOG_DEFAULT_BASE_URL = 'https://us.i.posthog.com'

/**
 * PostHog Cloud US origin for private endpoints (flag definitions, personal
 * API key). Used for management calls whenever the base URL is
 * `POSTHOG_DEFAULT_BASE_URL`; a sandbox that manages flags must allow this
 * host as well.
 */
export const POSTHOG_DEFAULT_PRIVATE_API_URL = 'https://us.posthog.com'

/** How long one flag evaluation request may take by default, in milliseconds. */
export const POSTHOG_EVALUATION_TIMEOUT_MS = 3_000

/** How long one flag management request may take, in milliseconds. */
export const POSTHOG_MANAGEMENT_TIMEOUT_MS = 10_000

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'feature-flags-posthog'

/** Flag definitions fetched per management list request. */
const PAGE_SIZE = 100

/** The longest slice of a non-JSON response kept in an error message. */
const MAX_RAW_BODY_LENGTH = 500

/** At most one degraded-evaluation log line per kind per this many milliseconds. */
const WARN_INTERVAL_MS = 60_000

/**
 * PostHog Cloud keeps public and private endpoints on different origins of the
 * same region. Any other base URL (self-hosted, a proxy, the legacy
 * `app.posthog.com`) serves both from one origin.
 */
const PRIVATE_API_ORIGINS = new Map<string, string>([
  [POSTHOG_DEFAULT_BASE_URL, POSTHOG_DEFAULT_PRIVATE_API_URL],
  ['https://eu.i.posthog.com', 'https://eu.posthog.com'],
])

/**
 * A failed PostHog API call: a non-2xx response, or a 2xx response that is not
 * the JSON the endpoint documents.
 *
 * `status` is the HTTP status, `code` is PostHog's machine-readable error code
 * (e.g. `authentication_failed`, `permission_denied`, `invalid_input`) when
 * the body carried one, and `body` is the parsed error body. Deliberately NOT
 * tagged with `statusCode` / `errorKey`: PostHog's status describes OUR request
 * to PostHog (a 401 is a bad key, a 403 a missing scope), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class PostHogApiError extends Error {
  /** HTTP status of the PostHog response. */
  readonly status: number
  /** PostHog's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: PostHogErrorBody | undefined

  /**
   * Builds the error from a failed PostHog response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body carried no `detail`).
   */
  constructor(status: number, body: PostHogErrorBody | undefined, rawBody: string) {
    const detail =
      body?.detail ?? (rawBody.trim().slice(0, MAX_RAW_BODY_LENGTH) || 'no response body')
    super(`PostHog API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'PostHogApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/** One HTTP exchange: what PostHog answered, parsed and raw. */
interface PostHogResponse {
  status: number
  parsed: unknown
  text: string
}

/** One outgoing request. */
interface PostHogRequest {
  method: 'GET' | 'POST' | 'PATCH'
  url: string
  timeoutMs: number
  headers?: Record<string, string>
  body?: unknown
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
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
 * Narrows a parsed error response to PostHog's `{ type, code, detail, attr }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): PostHogErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    type: typeof parsed.type === 'string' ? parsed.type : undefined,
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
    detail: typeof parsed.detail === 'string' ? parsed.detail : undefined,
    attr: typeof parsed.attr === 'string' ? parsed.attr : null,
  }
}

/**
 * Resolves the base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash. `POSTHOG_BASE_URL`
 * wins over `POSTHOG_HOST`.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.POSTHOG_BASE_URL || process.env.POSTHOG_HOST || POSTHOG_DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  )

/**
 * Resolves the origin of the private (personal API key) endpoints: the
 * region's app origin on PostHog Cloud, otherwise the base URL itself.
 * @returns The private API base URL without a trailing slash.
 */
const resolvePrivateApiUrl = (): string => {
  const baseUrl = resolveBaseUrl()
  return PRIVATE_API_ORIGINS.get(baseUrl) ?? baseUrl
}

/**
 * Sends one JSON request and reads the answer. Redirects are refused so a
 * key is never re-sent to another origin, and the request is abandoned after
 * its timeout so a stalled PostHog cannot stall the caller.
 * @param request - The request to send.
 * @returns The status, the parsed JSON body and the raw text of a 2xx response.
 */
const send = async (request: PostHogRequest): Promise<PostHogResponse> => {
  const hasBody = request.body !== undefined
  const response = await fetch(request.url, {
    method: request.method,
    redirect: 'error',
    headers: {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...request.headers,
    },
    ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
    signal: AbortSignal.timeout(request.timeoutMs),
  })

  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    throw new PostHogApiError(response.status, toErrorBody(parsed), text)
  }

  return { status: response.status, parsed, text }
}

/**
 * Decodes a flag payload. PostHog stores payloads as JSON-encoded strings.
 * @param payload - The payload as PostHog sent it.
 * @returns The decoded value, or the payload unchanged when it is not a JSON string.
 */
const decodePayload = (payload: unknown): unknown => {
  if (typeof payload !== 'string') return payload
  try {
    return JSON.parse(payload) as unknown
  } catch (_error) {
    // Intentional: a payload that is not JSON is handed over as the plain
    // string PostHog sent.
    return payload
  }
}

/**
 * Normalizes one entry of the `/flags` response.
 * @param key - The flag key.
 * @param value - PostHog's detail object for the flag.
 * @returns The normalized evaluation; anything PostHog did not mark enabled is off.
 */
const toFlagEvaluation = (key: string, value: unknown): PostHogFlagEvaluation => {
  const detail = isRecord(value) ? value : {}
  const evaluation: PostHogFlagEvaluation = {
    key,
    enabled: detail.enabled === true && detail.failed !== true,
  }
  if (typeof detail.variant === 'string') evaluation.variant = detail.variant
  const payload = isRecord(detail.metadata) ? detail.metadata.payload : undefined
  if (payload !== undefined && payload !== null) evaluation.payload = decodePayload(payload)
  const reason = isRecord(detail.reason) ? detail.reason.code : undefined
  if (typeof reason === 'string') evaluation.reason = reason
  return evaluation
}

/**
 * Evaluates flags for one user. Environment is read INSIDE the call — never
 * at import time — so a `POSTHOG_API_KEY` / `POSTHOG_HOST` resolved into
 * `process.env` after this module is imported is the value used.
 * @param request - Who to evaluate for, and with which properties.
 * @returns The normalized evaluation result.
 */
const evaluateRequest = async (
  request: PostHogEvaluationRequest,
): Promise<PostHogEvaluationResult> => {
  const apiKey = process.env.POSTHOG_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque PostHog 401 from an unauthenticated request.
    throw configNotConfiguredError('POSTHOG_API_KEY', 'feature flag evaluation')
  }

  const { status, parsed, text } = await send({
    method: 'POST',
    url: `${resolveBaseUrl()}/flags/?v=2`,
    timeoutMs: request.timeoutMs ?? POSTHOG_EVALUATION_TIMEOUT_MS,
    body: {
      api_key: apiKey,
      distinct_id: request.distinctId,
      // This request comes from the server, so its IP says nothing about the user.
      geoip_disable: true,
      // A plain fetch is not recognized as a server SDK, and PostHog then
      // leaves out every flag that is limited to one runtime.
      evaluation_runtime: request.evaluationRuntime ?? 'server',
      ...(request.personProperties ? { person_properties: request.personProperties } : {}),
      ...(request.groups ? { groups: request.groups } : {}),
      ...(request.groupProperties ? { group_properties: request.groupProperties } : {}),
      ...(request.flagKeys ? { flag_keys_to_evaluate: request.flagKeys } : {}),
      ...(request.evaluationContexts?.length
        ? { evaluation_contexts: request.evaluationContexts }
        : {}),
    },
  })

  if (!isRecord(parsed) || !isRecord(parsed.flags)) {
    throw new PostHogApiError(status, undefined, `unexpected /flags response: ${text}`)
  }

  return {
    flags: Object.fromEntries(
      Object.entries(parsed.flags).map(([key, value]) => [key, toFlagEvaluation(key, value)]),
    ),
    errorsWhileComputingFlags: parsed.errorsWhileComputingFlags === true,
    quotaLimited:
      Array.isArray(parsed.quotaLimited) && parsed.quotaLimited.includes('feature_flags'),
    ...(typeof parsed.requestId === 'string' ? { requestId: parsed.requestId } : {}),
  }
}

/**
 * Normalizes one property condition of a flag definition.
 * @param value - The condition as PostHog sent it.
 * @returns The typed condition.
 */
const toPropertyFilter = (value: unknown): PostHogPropertyFilter => {
  const property = isRecord(value) ? value : {}
  return {
    key: typeof property.key === 'string' ? property.key : String(property.key ?? ''),
    value: property.value,
    operator: typeof property.operator === 'string' ? property.operator : null,
    ...(typeof property.type === 'string' ? { type: property.type } : {}),
  }
}

/**
 * Normalizes one release condition of a flag definition.
 * @param value - The release condition as PostHog sent it.
 * @returns The typed release condition.
 */
const toConditionGroup = (value: unknown): PostHogConditionGroup => {
  const group = isRecord(value) ? value : {}
  return {
    properties: Array.isArray(group.properties) ? group.properties.map(toPropertyFilter) : [],
    rollout_percentage:
      typeof group.rollout_percentage === 'number' ? group.rollout_percentage : null,
    variant: typeof group.variant === 'string' ? group.variant : null,
  }
}

/**
 * Normalizes a flag's `filters` document, typing its release conditions and
 * keeping every other key as PostHog sent it.
 * @param value - The `filters` value as PostHog sent it.
 * @returns The typed document.
 */
const toFilters = (value: unknown): PostHogFlagFilters => {
  if (!isRecord(value)) return {}
  const { groups, ...rest } = value
  return Array.isArray(groups) ? { ...rest, groups: groups.map(toConditionGroup) } : rest
}

/**
 * Narrows a parsed response to a flag definition.
 * @param value - The parsed JSON value.
 * @returns The definition, or `undefined` when the value has no numeric `id` and string `key`.
 */
const toFlagDefinition = (value: unknown): PostHogFlagDefinition | undefined => {
  if (!isRecord(value) || typeof value.id !== 'number' || typeof value.key !== 'string') {
    return undefined
  }
  return {
    id: value.id,
    key: value.key,
    name: typeof value.name === 'string' ? value.name : '',
    active: value.active === true,
    deleted: value.deleted === true,
    filters: toFilters(value.filters),
    version: typeof value.version === 'number' ? value.version : null,
    created_at: typeof value.created_at === 'string' ? value.created_at : '',
    updated_at: typeof value.updated_at === 'string' ? value.updated_at : null,
  }
}

/**
 * Sends one feature flag REST API request with the personal API key.
 * Environment is read INSIDE the call, never at import time.
 * @param method - The HTTP method.
 * @param path - The path below `/feature_flags/` (an id, a query string, or empty).
 * @param options - The project the call targets.
 * @param body - The JSON body, for a write.
 * @returns The status, the parsed JSON body and the raw text of a 2xx response.
 */
const manage = async (
  method: PostHogRequest['method'],
  path: string,
  options: PostHogProjectOptions | undefined,
  body?: PostHogFlagWrite,
): Promise<PostHogResponse> => {
  const personalApiKey = process.env.POSTHOG_PERSONAL_API_KEY
  if (!personalApiKey) {
    throw configNotConfiguredError('POSTHOG_PERSONAL_API_KEY', 'feature flag management')
  }
  const projectId = options?.projectId || process.env.POSTHOG_PROJECT_ID
  if (!projectId) {
    throw configNotConfiguredError('POSTHOG_PROJECT_ID', 'feature flag management')
  }

  return send({
    method,
    url: `${resolvePrivateApiUrl()}/api/projects/${encodeURIComponent(projectId)}/feature_flags/${path}`,
    timeoutMs: POSTHOG_MANAGEMENT_TIMEOUT_MS,
    headers: { Authorization: `Bearer ${personalApiKey}` },
    body,
  })
}

/**
 * Reads the single flag definition a create or update answers with.
 * @param response - The PostHog response.
 * @returns The definition.
 */
const readDefinition = (response: PostHogResponse): PostHogFlagDefinition => {
  const definition = toFlagDefinition(response.parsed)
  if (!definition) {
    throw new PostHogApiError(
      response.status,
      undefined,
      `unexpected feature flag response: ${response.text}`,
    )
  }
  return definition
}

/**
 * Lists flag definitions page by page, leaving out soft-deleted flags.
 * @param options - The project, and an optional exact `key` to look up.
 * @returns Every matching definition.
 */
const listDefinitions = async (
  options?: PostHogProjectOptions & { key?: string },
): Promise<PostHogFlagDefinition[]> => {
  const definitions: PostHogFlagDefinition[] = []
  let offset = 0
  let hasMore = true
  while (hasMore) {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) })
    if (options?.key) query.set('key', options.key)
    const { status, parsed, text } = await manage('GET', `?${query.toString()}`, options)
    if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
      throw new PostHogApiError(status, undefined, `unexpected feature flag list response: ${text}`)
    }
    for (const result of parsed.results) {
      const definition = toFlagDefinition(result)
      if (definition && !definition.deleted) definitions.push(definition)
    }
    offset += parsed.results.length
    hasMore = typeof parsed.next === 'string' && parsed.results.length > 0
  }
  return definitions
}

/**
 * Names a failure for telemetry by its class, never by its content.
 * @param error - The thrown value.
 * @returns A stable name: the HTTP status for a PostHog answer, a config marker, or a generic name.
 */
const failureName = (error: unknown): string => {
  if (error instanceof PostHogApiError) return `PostHogHttp${error.status}`
  if (isRecord(error) && error.errorKey === 'config.notConfigured') return 'PostHogNotConfigured'
  return 'PostHogError'
}

/**
 * Runs one PostHog operation, reporting a failure to `bond.failure` telemetry
 * before rethrowing it unchanged.
 * @param operation - The operation name for telemetry.
 * @param run - The operation.
 * @returns Whatever the operation returns.
 */
const tracked = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    const code = error instanceof PostHogApiError ? error.code : undefined
    trackBondFailure({
      bond: BOND,
      operation,
      error: { name: failureName(error) },
      ...(code ? { detail: code } : {}),
    })
    throw error
  }
}

const lastWarnedAt = new Map<string, number>()

/**
 * Reports an evaluation PostHog answered with flags switched off for its own
 * reasons. Nothing is thrown, so telemetry and one log line per minute are the
 * only trace that flags are evaluating as off.
 * @param name - The telemetry name of the degradation.
 * @param message - The log line.
 */
const reportDegraded = (name: string, message: string): void => {
  trackBondFailure({ bond: BOND, operation: 'evaluate', error: { name } })
  const now = Date.now()
  const warnedAt = lastWarnedAt.get(name)
  if (warnedAt !== undefined && now - warnedAt < WARN_INTERVAL_MS) return
  lastWarnedAt.set(name, now)
  getLogger().warn(message)
}

/**
 * The shared client. Nothing is read or sent until a method is called.
 */
const client: PostHogClient = {
  async evaluate(request) {
    if (!request.distinctId) {
      throw new TypeError('PostHog flag evaluation needs a non-empty distinctId')
    }
    const result = await tracked('evaluate', () => evaluateRequest(request))
    if (result.quotaLimited) {
      reportDegraded(
        'PostHogQuotaLimited',
        'PostHog feature flags are over quota: every flag evaluates as off until the quota is raised in PostHog billing.',
      )
    } else if (result.errorsWhileComputingFlags) {
      reportDegraded(
        'PostHogPartialEvaluation',
        'PostHog could not compute some feature flags: they evaluate as off until PostHog recovers.',
      )
    }
    return result
  },

  listFlags(options) {
    return tracked('listFlags', () => listDefinitions(options))
  },

  createFlag(flag, options) {
    return tracked('createFlag', async () =>
      readDefinition(await manage('POST', '', options, flag)),
    )
  },

  updateFlag(id, changes, options) {
    return tracked('updateFlag', async () =>
      readDefinition(await manage('PATCH', `${id}/`, options, changes)),
    )
  },
}

/**
 * Returns the PostHog HTTP client. Nothing is configured up front: the keys,
 * the project and the base URL are read from the environment on every call.
 *
 * @returns The PostHog client.
 */
export const getClient = (): PostHogClient => client
