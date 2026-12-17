/**
 * 1Password Connect HTTP client — connection settings resolved from the
 * environment on every call, one `fetch` wrapper, and parsers that narrow
 * Connect's JSON to the typed shapes in `types.ts`.
 *
 * Internal to the package: the provider is the public surface.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { ONEPASSWORD_CONNECT_API_PATH, ONEPASSWORD_CONNECT_TIMEOUT_MS } from './constants.js'
import {
  OnePasswordApiError,
  OnePasswordConfigError,
  OnePasswordNetworkError,
  OnePasswordResponseError,
} from './errors.js'
import type {
  OnePasswordErrorBody,
  OnePasswordField,
  OnePasswordItem,
  OnePasswordItemSummary,
  OnePasswordProviderOptions,
  OnePasswordVault,
} from './types.js'

/** What a missing setting disables, quoted in the "not configured" error. */
const CAPABILITY = '1Password secrets'

/** Fully resolved settings for one provider call. */
export interface OnePasswordConnection {
  /** API base URL without a trailing slash, e.g. `http://localhost:8080/v1`. */
  baseUrl: string
  /** Connect access token. */
  token: string
  /** Vault ID or exact vault title. */
  vault: string
}

/** One request to the Connect API. */
export interface OnePasswordRequest {
  /**
   * HTTP method.
   * @default 'GET'
   */
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** JSON request body. */
  body?: unknown
  /** Values (such as a secret being written) to redact from error text, besides the token. */
  sensitive?: string[]
}

/**
 * Whether a value is a non-null, non-array object.
 * @param value - Any value.
 * @returns `true` for a JSON object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads an optional string property, ignoring any other type.
 * @param record - The object to read from.
 * @param key - The property name.
 * @returns The string, or `undefined`.
 */
const optionalString = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * Trims a setting and treats an empty result as unset.
 * @param value - The raw option or environment value.
 * @returns The trimmed value, or `undefined` when empty.
 */
const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Validates an http(s) URL setting and normalizes it to `origin + path`
 * without a trailing slash.
 * @param raw - The setting's value.
 * @param key - The environment variable it comes from (used in errors).
 * @returns The normalized URL.
 */
const parseHttpUrl = (raw: string, key: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    // The URL parser's own message adds nothing; name the setting and the fix instead.
    throw new OnePasswordConfigError(key, 'must be an http(s) URL such as http://localhost:8080.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OnePasswordConfigError(key, 'must be an http(s) URL such as http://localhost:8080.')
  }
  if (url.username || url.password) {
    throw new OnePasswordConfigError(
      key,
      'must not contain credentials; put the token in OP_CONNECT_TOKEN.',
    )
  }
  if (url.search || url.hash) {
    throw new OnePasswordConfigError(key, 'must not contain a query string or fragment.')
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * Resolves the connection settings for one call. Explicit options win over
 * the environment; within each, a base URL wins over a host. Environment
 * variables are read here, on every call — never at import time.
 * @param options - Provider options.
 * @returns The validated connection settings.
 */
export function resolveConnection(options: OnePasswordProviderOptions): OnePasswordConnection {
  const sources = [
    { value: clean(options.baseUrl), key: 'OP_CONNECT_BASE_URL', isHost: false },
    { value: clean(options.host), key: 'OP_CONNECT_HOST', isHost: true },
    { value: clean(process.env.OP_CONNECT_BASE_URL), key: 'OP_CONNECT_BASE_URL', isHost: false },
    { value: clean(process.env.OP_CONNECT_HOST), key: 'OP_CONNECT_HOST', isHost: true },
  ]
  const source = sources.find((candidate) => candidate.value !== undefined)
  if (!source?.value) throw configNotConfiguredError('OP_CONNECT_HOST', CAPABILITY)
  const url = parseHttpUrl(source.value, source.key)
  // A host gets the API path appended (a host already ending in /v1 keeps it once);
  // a base URL is used exactly as given.
  const baseUrl = source.isHost ? `${url.replace(/\/v1$/, '')}${ONEPASSWORD_CONNECT_API_PATH}` : url

  const token = clean(options.token ?? process.env.OP_CONNECT_TOKEN)
  if (!token) throw configNotConfiguredError('OP_CONNECT_TOKEN', CAPABILITY)
  if (/[^\x21-\x7e]/.test(token)) {
    throw new OnePasswordConfigError(
      'OP_CONNECT_TOKEN',
      'is malformed: it contains spaces, line breaks or non-ASCII characters. Copy the token again.',
    )
  }

  const vault = clean(options.vault ?? process.env.OP_CONNECT_VAULT)
  if (!vault) throw configNotConfiguredError('OP_CONNECT_VAULT', CAPABILITY)

  return { baseUrl, token, vault }
}

/**
 * Replaces every occurrence of each sensitive value with `[redacted]`.
 * @param text - Text that may echo request content.
 * @param values - Values that must never appear in errors.
 * @returns The redacted text.
 */
const redact = (text: string, values: string[]): string =>
  values
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length)
    .reduce((result, value) => result.split(value).join('[redacted]'), text)

/**
 * Parses JSON, reporting failure instead of throwing (a `SyntaxError` quotes
 * the body, which may hold secret values).
 * @param text - Raw response text.
 * @returns `{ ok: true, value }`, or `{ ok: false }` when the text is not JSON.
 */
const parseJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (_error) {
    // Intentional: the caller reports an unparseable body without quoting it.
    return { ok: false }
  }
}

/**
 * Narrows a parsed error response to Connect's `{ status, message }` shape.
 * @param text - The redacted raw error body.
 * @returns The error body, or `undefined` when it was not a JSON object.
 */
const toErrorBody = (text: string): OnePasswordErrorBody | undefined => {
  const parsed = parseJson(text)
  if (!parsed.ok || !isRecord(parsed.value)) return undefined
  return {
    status: typeof parsed.value.status === 'number' ? parsed.value.status : undefined,
    message: optionalString(parsed.value, 'message'),
  }
}

/**
 * Extracts a credential-free reason from a rejected `fetch`: the timeout or
 * abort name, a refused redirect, or a system error code such as
 * `ECONNREFUSED`. Free-form messages are never used.
 * @param error - The rejection value.
 * @returns The reason, or `undefined`.
 */
const networkReason = (error: unknown): string | undefined => {
  if (!isRecord(error)) return undefined
  const { name, cause } = error
  if (name === 'TimeoutError' || name === 'AbortError') return name
  if (cause instanceof Error && cause.message === 'unexpected redirect') return 'redirect refused'
  const code = isRecord(cause) ? cause.code : undefined
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : undefined
}

/**
 * Sends one authenticated request to the Connect API. Redirects are refused
 * (so the token is never forwarded), the whole exchange is bounded by
 * {@link ONEPASSWORD_CONNECT_TIMEOUT_MS}, and error text is redacted.
 * @param connection - Resolved connection settings.
 * @param path - API path below the base URL, starting with `/`.
 * @param request - Method, JSON body and values to redact.
 * @returns The parsed JSON body, or `undefined` for an empty body (e.g. a 204).
 */
export async function connectRequest(
  connection: OnePasswordConnection,
  path: string,
  request: OnePasswordRequest = {},
): Promise<unknown> {
  const { method = 'GET', body, sensitive = [] } = request
  const headers: Record<string, string> = {
    Authorization: `Bearer ${connection.token}`,
    Accept: 'application/json',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  let text: string
  try {
    response = await fetch(`${connection.baseUrl}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(ONEPASSWORD_CONNECT_TIMEOUT_MS),
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    text = await response.text()
  } catch (error) {
    // Never attach the original: fetch can quote a malformed Authorization header.
    throw new OnePasswordNetworkError(networkReason(error))
  }

  if (!response.ok) {
    const redacted = redact(text, [connection.token, ...sensitive])
    throw new OnePasswordApiError(response.status, toErrorBody(redacted), redacted)
  }
  if (!text.trim()) return undefined
  const parsed = parseJson(text)
  if (!parsed.ok) throw new OnePasswordResponseError('JSON body')
  return parsed.value
}

/**
 * Narrows `GET /v1/vaults` to vaults.
 * @param body - Parsed response body.
 * @returns The vaults.
 */
export function parseVaults(body: unknown): OnePasswordVault[] {
  if (!Array.isArray(body)) throw new OnePasswordResponseError('vault list')
  return body.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
      throw new OnePasswordResponseError('vault list')
    }
    return { id: entry.id, name: entry.name }
  })
}

/**
 * Narrows one item summary, shared by the list and full-item parsers.
 * @param entry - One parsed item object.
 * @param what - What is being parsed (used in errors).
 * @returns The summary.
 */
const toSummary = (entry: unknown, what: string): OnePasswordItemSummary => {
  if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.title !== 'string') {
    throw new OnePasswordResponseError(what)
  }
  return {
    id: entry.id,
    title: entry.title,
    category: optionalString(entry, 'category'),
    state: optionalString(entry, 'state'),
  }
}

/**
 * Narrows `GET /v1/vaults/{vaultId}/items` to item summaries.
 * @param body - Parsed response body.
 * @returns The item summaries.
 */
export function parseItemSummaries(body: unknown): OnePasswordItemSummary[] {
  if (!Array.isArray(body)) throw new OnePasswordResponseError('item list')
  return body.map((entry: unknown) => toSummary(entry, 'item list'))
}

/**
 * Narrows `GET /v1/vaults/{vaultId}/items/{itemId}` to a full item.
 * @param body - Parsed response body.
 * @returns The item with its fields.
 */
export function parseItem(body: unknown): OnePasswordItem {
  const summary = toSummary(body, 'item')
  const rawFields = isRecord(body) ? body.fields : undefined
  if (rawFields !== undefined && !Array.isArray(rawFields)) {
    throw new OnePasswordResponseError('item')
  }
  const fields = (rawFields ?? []).map((field: unknown): OnePasswordField => {
    if (!isRecord(field) || typeof field.id !== 'string') {
      throw new OnePasswordResponseError('item')
    }
    if (field.value !== undefined && typeof field.value !== 'string') {
      throw new OnePasswordResponseError('item')
    }
    return {
      id: field.id,
      label: optionalString(field, 'label'),
      value: field.value,
      type: optionalString(field, 'type'),
      purpose: optionalString(field, 'purpose'),
    }
  })
  return { ...summary, fields }
}
