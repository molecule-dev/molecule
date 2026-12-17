/**
 * Mistral HTTP plumbing shared by `chat()` and `listModels()`: lazy
 * configuration, request headers, error-body parsing and failure telemetry.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when a module is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { MISTRAL_DEFAULT_BASE_URL, MISTRAL_DEFAULT_MODEL } from './constants.js'
import { MistralApiError } from './errors.js'
import type { MistralConfig, MistralErrorBody } from './types.js'
import { isRecord, parseJson } from './utilities.js'

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'ai-mistral'

/** The longest error message kept from a Mistral response. */
const MAX_MESSAGE_LENGTH = 500

/** The vendor operations this bond performs. */
export type MistralOperation = 'chat' | 'listModels'

/**
 * Emit `bond.failure` for a failed Mistral operation. Only a class name and a
 * class-stable detail are sent — never the vendor's message, which can quote
 * the request (a validation error names the rejected input).
 *
 * @param operation - What the bond was doing.
 * @param name - The failure class, e.g. `MistralHttp429` or `MistralNetworkError`.
 * @param detail - Mistral's error code or type, when the response carried one.
 */
export function reportFailure(operation: MistralOperation, name: string, detail?: string): void {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name },
    ...(detail && /^[\w.:-]{1,64}$/.test(detail) ? { detail } : {}),
  })
}

/**
 * Resolve the API key on each call (late secrets resolution is honored).
 *
 * @param config - The provider configuration.
 * @param operation - What the bond is about to do, for telemetry.
 * @param capability - What is disabled without the key, for the error message.
 * @returns The API key.
 * @throws {Error} The tagged config-missing error (a clean 503 naming `MISTRAL_API_KEY`).
 */
export function resolveApiKey(
  config: MistralConfig,
  operation: MistralOperation,
  capability: string,
): string {
  const apiKey = config.apiKey || process.env.MISTRAL_API_KEY
  if (!apiKey) {
    reportFailure(operation, 'MistralNotConfigured')
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Mistral 401 from an unauthenticated request.
    throw configNotConfiguredError('MISTRAL_API_KEY', capability)
  }
  return apiKey
}

/**
 * Resolve the API base URL on each call, trimming any trailing slash.
 *
 * @param config - The provider configuration.
 * @returns The base URL without a trailing slash.
 */
export function resolveBaseUrl(config: MistralConfig): string {
  return (config.baseUrl || process.env.MISTRAL_BASE_URL || MISTRAL_DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  )
}

/**
 * Resolve the default model on each call.
 *
 * @param config - The provider configuration.
 * @returns The model id used when a chat call names none.
 */
export function resolveModel(config: MistralConfig): string {
  return config.defaultModel || process.env.MISTRAL_MODEL || MISTRAL_DEFAULT_MODEL
}

/**
 * Build the headers every Mistral request carries.
 *
 * @param apiKey - The resolved API key.
 * @param extra - Request-specific headers.
 * @returns The request headers.
 */
export function requestHeaders(
  apiKey: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...extra }
}

/**
 * Name the failure class of a request that never produced a response.
 *
 * @param error - The value `fetch` rejected with.
 * @returns `MistralTimeout` for a timeout, `MistralNetworkError` for anything else.
 */
export function networkFailureName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TimeoutError'
    ? 'MistralTimeout'
    : 'MistralNetworkError'
}

/**
 * Describe one entry of a validation error list as `<field path>: <problem>`.
 * The entry's `input` (the rejected value, which can be request content) is
 * never read.
 *
 * @param issue - One entry of a `detail` list.
 * @returns The description, or `undefined` when the entry has no message.
 */
function describeIssue(issue: unknown): string | undefined {
  if (typeof issue === 'string') return issue.trim() || undefined
  if (!isRecord(issue) || typeof issue.msg !== 'string' || !issue.msg) return undefined
  const path = Array.isArray(issue.loc)
    ? issue.loc.filter((part) => typeof part === 'string' || typeof part === 'number').join('.')
    : ''
  return path ? `${path}: ${issue.msg}` : issue.msg
}

/**
 * Read the human-readable explanation out of a `message` / `detail` value,
 * which Mistral sends as a string, a list of validation issues, or an object
 * wrapping either.
 *
 * @param value - The `message`, `detail` or `error` value of an error body.
 * @returns The explanation, or `undefined` when there is none.
 */
function explain(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    const issues = value.map(describeIssue).filter((issue) => issue !== undefined)
    return issues.length > 0 ? issues.join('; ') : undefined
  }
  if (isRecord(value)) return explain(value.detail) ?? explain(value.message)
  return undefined
}

/**
 * Parse a rejected response's body into the fields this bond reads.
 *
 * @param text - The rejected response's body text.
 * @returns The error body, or `undefined` when the text carried none of the fields.
 */
export function parseErrorBody(text: string): MistralErrorBody | undefined {
  const parsed = parseJson(text)
  if (!isRecord(parsed)) return undefined
  // A gateway in front of Mistral may wrap the error the OpenAI way: `{ error: { … } }`.
  const root = isRecord(parsed.error) ? parsed.error : parsed
  const message = (explain(root.message) ?? explain(root.detail) ?? explain(parsed.error))?.slice(
    0,
    MAX_MESSAGE_LENGTH,
  )
  const type = typeof root.type === 'string' && root.type ? root.type : undefined
  const code =
    typeof root.code === 'string' && root.code
      ? root.code
      : typeof root.code === 'number'
        ? String(root.code)
        : undefined
  if (!message && !type && !code) return undefined
  return {
    ...(message ? { message } : {}),
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
  }
}

/**
 * Build the error for a non-2xx Mistral response.
 *
 * @param status - HTTP status of the response.
 * @param text - The response's body text.
 * @returns The error describing the rejection.
 */
export function apiErrorFrom(status: number, text: string): MistralApiError {
  return new MistralApiError(status, parseErrorBody(text), text)
}
