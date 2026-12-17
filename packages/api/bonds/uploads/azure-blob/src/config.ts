/**
 * Configuration for the Azure Blob Storage uploads bond: the connection-string parser, the
 * env-driven configuration of the default provider, and the validation every store's
 * configuration passes before a request is signed.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so a
// `configNotConfiguredError` names the setting's instructions even when
// config.js is imported directly (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  AzureBlobAccessTier,
  AzureBlobUploadsConfig,
  AzureStorageConnectionString,
  AzureStorageCredentials,
} from './types.js'

/**
 * Azure Blob Storage's public-cloud blob endpoint, `{account}` standing for the storage account
 * name. Override it with `AZURE_STORAGE_BASE_URL` (or a connection string's `BlobEndpoint`, or
 * `baseUrl` in `createProvider()`).
 */
export const AZURE_STORAGE_DEFAULT_BASE_URL = 'https://{account}.blob.core.windows.net'

/** The endpoint suffix of Azure's public cloud. */
export const AZURE_STORAGE_DEFAULT_ENDPOINT_SUFFIX = 'core.windows.net'

/** Bytes buffered per staged block when `blockSizeBytes` is not set (4 MiB). */
export const AZURE_BLOB_DEFAULT_BLOCK_SIZE_BYTES = 4 * 1024 * 1024

/** The largest block Azure accepts (`Put Block`, version 2019-12-12 and later): 4,000 MiB. */
export const AZURE_BLOB_MAX_BLOCK_SIZE_BYTES = 4000 * 1024 * 1024

/** Milliseconds to wait for one request's response headers when `requestTimeoutMs` is not set. */
export const AZURE_BLOB_DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/** The longest blob name Azure accepts, in characters. */
export const AZURE_BLOB_MAX_NAME_CHARS = 1024

/** Length of the lowercase v4 UUID every minted blob name ends with. */
const FILE_ID_SUFFIX_LENGTH = 36

const ACCESS_TIERS: ReadonlySet<string> = new Set(['Hot', 'Cool', 'Cold', 'Archive'])

/**
 * A store's configuration after validation: every optional field filled in, the endpoint
 * normalized (no trailing slash).
 */
export interface ResolvedAzureBlobConfig {
  /** The account name and key requests are signed with. */
  credentials: AzureStorageCredentials
  /** The container name. */
  container: string
  /** The blob service endpoint, without a trailing slash. */
  baseUrl: string
  /** The blob name prefix (`''` when unset). */
  keyPrefix: string
  /** Bytes buffered per staged block. */
  blockSizeBytes: number
  /** Milliseconds to wait for one request's response headers. */
  requestTimeoutMs: number
  /** Access tier of every uploaded blob, when set. */
  accessTier?: AzureBlobAccessTier
}

/**
 * Builds a storage account's blob endpoint from its name, endpoint suffix and protocol.
 * @param accountName - The storage account name.
 * @param endpointSuffix - The cloud's endpoint suffix (`core.windows.net` by default).
 * @param protocol - `https` (default) or `http`.
 * @returns The blob endpoint, e.g. `https://myapp.blob.core.windows.net`.
 */
export function defaultBaseUrl(
  accountName: string,
  endpointSuffix: string = AZURE_STORAGE_DEFAULT_ENDPOINT_SUFFIX,
  protocol: string = 'https',
): string {
  if (endpointSuffix === AZURE_STORAGE_DEFAULT_ENDPOINT_SUFFIX && protocol === 'https') {
    return AZURE_STORAGE_DEFAULT_BASE_URL.replace('{account}', accountName)
  }
  return `${protocol}://${accountName}.blob.${endpointSuffix}`
}

/**
 * Parses an Azure Storage connection string (`Key=Value` pairs separated by `;`, keys matched
 * case-insensitively). Values keep everything after the first `=`, so a base64 `AccountKey`
 * with `=` padding survives. Unknown keys are ignored.
 * @param value - The connection string.
 * @returns The fields it carries.
 */
export function parseConnectionString(value: string): AzureStorageConnectionString {
  const result: AzureStorageConnectionString = {}
  for (const part of value.split(';')) {
    const pair = part.trim()
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const key = pair.slice(0, eq).trim().toLowerCase()
    const val = pair.slice(eq + 1).trim()
    if (!val) continue
    switch (key) {
      case 'accountname':
        result.accountName = val
        break
      case 'accountkey':
        result.accountKey = val
        break
      case 'blobendpoint':
        result.blobEndpoint = val
        break
      case 'defaultendpointsprotocol':
        result.defaultEndpointsProtocol = val.toLowerCase()
        break
      case 'endpointsuffix':
        result.endpointSuffix = val
        break
      case 'sharedaccesssignature':
        result.sharedAccessSignature = val
        break
      case 'usedevelopmentstorage':
        result.useDevelopmentStorage = val.toLowerCase() === 'true'
        break
      default:
        break
    }
  }
  return result
}

/**
 * Builds the store configuration the default `provider` uses, from the environment — read on
 * every call, so secrets resolved into `process.env` after import are honoured.
 *
 * `AZURE_STORAGE_CONNECTION_STRING` (its `AccountName`, `AccountKey`, `BlobEndpoint`,
 * `DefaultEndpointsProtocol` and `EndpointSuffix`) is read first; `AZURE_STORAGE_ACCOUNT_NAME` and
 * `AZURE_STORAGE_ACCOUNT_KEY` fill in what it lacks. `AZURE_STORAGE_CONTAINER` is always required,
 * and `AZURE_STORAGE_BASE_URL` overrides any endpoint. A missing setting throws
 * `configNotConfiguredError` (the API answers 503 `config.notConfigured`).
 *
 * @returns The env-driven configuration (not yet validated: see `resolveConfig()`).
 * @throws {Error} When a required setting is missing, or the connection string is `UseDevelopmentStorage=true`.
 */
export function configFromEnv(): AzureBlobUploadsConfig {
  const raw = process.env.AZURE_STORAGE_CONNECTION_STRING?.trim()
  const parsed = raw ? parseConnectionString(raw) : {}
  if (parsed.useDevelopmentStorage) {
    throw new Error(
      "AZURE_STORAGE_CONNECTION_STRING=UseDevelopmentStorage=true is not supported by @molecule/api-uploads-azure-blob: paste Azurite's full connection string (AccountName, AccountKey and BlobEndpoint) instead.",
    )
  }
  const accountName = parsed.accountName || process.env.AZURE_STORAGE_ACCOUNT_NAME?.trim()
  if (!accountName) {
    throw configNotConfiguredError('AZURE_STORAGE_ACCOUNT_NAME', 'Azure Blob uploads')
  }
  const accountKey = parsed.accountKey || process.env.AZURE_STORAGE_ACCOUNT_KEY?.trim()
  if (!accountKey) {
    throw configNotConfiguredError(
      'AZURE_STORAGE_ACCOUNT_KEY',
      parsed.sharedAccessSignature
        ? 'Azure Blob uploads (the connection string has a SharedAccessSignature but no AccountKey)'
        : 'Azure Blob uploads',
    )
  }
  const container = process.env.AZURE_STORAGE_CONTAINER?.trim()
  if (!container) {
    throw configNotConfiguredError('AZURE_STORAGE_CONTAINER', 'Azure Blob uploads')
  }
  const baseUrl =
    process.env.AZURE_STORAGE_BASE_URL?.trim() ||
    parsed.blobEndpoint ||
    (parsed.endpointSuffix || parsed.defaultEndpointsProtocol
      ? defaultBaseUrl(accountName, parsed.endpointSuffix, parsed.defaultEndpointsProtocol)
      : undefined)
  return { accountName, accountKey, container, ...(baseUrl ? { baseUrl } : {}) }
}

/**
 * Whether a string holds a control character (C0 or DEL).
 * @param value - The string to check.
 * @returns `true` when any character is below U+0020 or is U+007F.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Checks a blob name prefix: no leading `/`, no backslash or control character, no empty, `.` or
 * `..` segment (a trailing `/` is allowed), and short enough to leave room for the minted UUID.
 * @param prefix - The prefix to check.
 * @returns The prefix, unchanged.
 * @throws {Error} When the prefix could escape its folder or is not a valid blob name start.
 */
export function validateKeyPrefix(prefix: string): string {
  if (prefix === '') return prefix
  const invalid = (reason: string): Error =>
    new Error(`Azure Blob keyPrefix ${JSON.stringify(prefix)} is invalid: ${reason}.`)
  if (prefix.length > AZURE_BLOB_MAX_NAME_CHARS - FILE_ID_SUFFIX_LENGTH) {
    throw invalid(
      `it must be at most ${AZURE_BLOB_MAX_NAME_CHARS - FILE_ID_SUFFIX_LENGTH} characters`,
    )
  }
  if (prefix.includes('\\') || hasControlCharacter(prefix)) {
    throw invalid('it may not contain a backslash or a control character')
  }
  if (prefix.startsWith('/')) throw invalid('it may not start with "/"')
  const segments = prefix.split('/')
  const last = segments.pop() ?? ''
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw invalid('a path segment may not be empty, "." or ".."')
    }
  }
  if (last === '.' || last === '..') throw invalid('a path segment may not be "." or ".."')
  return prefix
}

/**
 * Validates a store configuration and fills in its defaults. The account key is never echoed in
 * an error.
 * @param config - The configuration to check.
 * @returns The resolved configuration.
 * @throws {Error} When any field is invalid (account name, key, container, endpoint, prefix, block size, timeout, tier).
 */
export function resolveConfig(config: AzureBlobUploadsConfig): ResolvedAzureBlobConfig {
  const { accountName, accountKey, container } = config
  if (!/^[a-z0-9]{3,24}$/.test(accountName)) {
    throw new Error(
      `Azure storage account name ${JSON.stringify(accountName)} is invalid: use the account's 3-24 lowercase letters and digits.`,
    )
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(accountKey) || accountKey.length % 4 !== 0) {
    throw new Error(
      "Azure storage account key is not valid base64: copy key1 from the storage account's Access keys page.",
    )
  }
  if (!/^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(container)) {
    throw new Error(
      `Azure Blob container name ${JSON.stringify(container)} is invalid: use 3-63 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.`,
    )
  }

  const rawBaseUrl = config.baseUrl?.trim() || defaultBaseUrl(accountName)
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawBaseUrl)
  } catch (error) {
    // The URL constructor's own message names no setting; say which one is wrong.
    throw new Error(`Azure Blob base URL ${JSON.stringify(rawBaseUrl)} is not a valid URL.`, {
      cause: error,
    })
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(
      `Azure Blob base URL ${JSON.stringify(rawBaseUrl)} must use https:// or http://.`,
    )
  }
  if (parsedUrl.search || parsedUrl.hash || parsedUrl.username || parsedUrl.password) {
    throw new Error(
      'Azure Blob base URL must be the bare blob endpoint: no query string, fragment or credentials.',
    )
  }
  const baseUrl = parsedUrl.toString().replace(/\/+$/, '')

  const blockSizeBytes = config.blockSizeBytes ?? AZURE_BLOB_DEFAULT_BLOCK_SIZE_BYTES
  if (
    !Number.isInteger(blockSizeBytes) ||
    blockSizeBytes < 1 ||
    blockSizeBytes > AZURE_BLOB_MAX_BLOCK_SIZE_BYTES
  ) {
    throw new RangeError(
      `blockSizeBytes must be a whole number from 1 to ${AZURE_BLOB_MAX_BLOCK_SIZE_BYTES} (got ${String(blockSizeBytes)}).`,
    )
  }
  const requestTimeoutMs = config.requestTimeoutMs ?? AZURE_BLOB_DEFAULT_REQUEST_TIMEOUT_MS
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new RangeError(
      `requestTimeoutMs must be a positive number (got ${String(requestTimeoutMs)}).`,
    )
  }
  if (config.accessTier !== undefined && !ACCESS_TIERS.has(config.accessTier)) {
    throw new Error(
      `accessTier must be 'Hot', 'Cool', 'Cold' or 'Archive' (got ${String(config.accessTier)}).`,
    )
  }

  return {
    credentials: { accountName, accountKey },
    container,
    baseUrl,
    keyPrefix: validateKeyPrefix(config.keyPrefix ?? ''),
    blockSizeBytes,
    requestTimeoutMs,
    ...(config.accessTier ? { accessTier: config.accessTier } : {}),
  }
}
