/**
 * Azure Storage request signing: the SharedKey `Authorization` header for REST calls and the
 * service SAS query that makes a blob URL readable for a limited time. Both are HMAC-SHA256 over
 * a canonical string, keyed with the base64-decoded account key (`node:crypto`, no SDK).
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import type { AzureStorageCredentials } from './types.js'

/** The Azure Storage REST API version every request and SAS of this bond is signed for. */
export const AZURE_STORAGE_API_VERSION = '2023-11-03'

/**
 * The parts of an outgoing request that a SharedKey signature covers.
 */
export interface SharedKeyRequest {
  /** HTTP method (`GET`, `PUT`, `HEAD`, `DELETE`). */
  method: string
  /** The full request URL, query included. */
  url: URL
  /** The request headers, names in lower case, `x-ms-date` and `x-ms-version` included. */
  headers: Readonly<Record<string, string>>
  /** Byte length of the request body (0 when there is none). */
  contentLength: number
}

/**
 * What a blob service SAS grants, for `blobSasStringToSign()` and `buildBlobSasQuery()`.
 */
export interface BlobSasInput {
  /** The container holding the blob. */
  container: string
  /** The blob name, unencoded (`prefix/uuid`). */
  blobName: string
  /** Signed permissions, in Azure's order (`r` for read). */
  permissions: string
  /** When the SAS stops working. */
  expiresOn: Date
  /** When the SAS starts working; omitted means immediately. */
  startsOn?: Date
  /** Allowed protocols; omitted allows both (needed for an `http://` Azurite endpoint). */
  protocol?: 'https' | 'https,http'
  /** `Content-Disposition` Azure answers with (`rscd`). */
  contentDisposition?: string
  /** `Content-Type` Azure answers with (`rsct`). */
  contentType?: string
}

/**
 * HMAC-SHA256 of a UTF-8 string under a base64 account key, as base64.
 * @param accountKey - The base64 account key.
 * @param text - The string to sign.
 * @returns The base64 signature.
 */
function hmacBase64(accountKey: string, text: string): string {
  return createHmac('sha256', Buffer.from(accountKey, 'base64'))
    .update(text, 'utf8')
    .digest('base64')
}

/**
 * An instant in the form a SAS carries: ISO 8601 UTC to the second (`2026-12-17T10:00:00Z`).
 * @param date - The instant.
 * @returns The formatted time.
 */
function sasTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Builds the SharedKey string-to-sign of a Blob service request (version 2015-02-21 and later):
 * the verb, the twelve standard headers (`Content-Length` empty when zero, `Date` empty because
 * `x-ms-date` is sent), the sorted `x-ms-*` headers and the canonicalized resource
 * (`/<account><encoded path>` plus each query parameter, lower-cased and sorted).
 * @param accountName - The storage account name.
 * @param request - The request to sign.
 * @returns The exact string Azure recomputes on its side.
 */
export function sharedKeyStringToSign(accountName: string, request: SharedKeyRequest): string {
  const header = (name: string): string => request.headers[name] ?? ''
  const standard = [
    request.method.toUpperCase(),
    header('content-encoding'),
    header('content-language'),
    request.contentLength > 0 ? String(request.contentLength) : '',
    header('content-md5'),
    header('content-type'),
    header('date'),
    header('if-modified-since'),
    header('if-match'),
    header('if-none-match'),
    header('if-unmodified-since'),
    header('range'),
  ]
  const canonicalHeaders = Object.keys(request.headers)
    .filter((name) => name.startsWith('x-ms-'))
    .sort()
    .map((name) => `${name}:${(request.headers[name] ?? '').trim()}\n`)
    .join('')

  const params = new Map<string, string[]>()
  for (const [name, value] of request.url.searchParams) {
    const key = name.toLowerCase()
    params.set(key, [...(params.get(key) ?? []), value])
  }
  const canonicalQuery = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, values]) => `\n${name}:${[...values].sort().join(',')}`)
    .join('')

  return `${standard.join('\n')}\n${canonicalHeaders}/${accountName}${request.url.pathname}${canonicalQuery}`
}

/**
 * Signs a Blob service request with the account key (SharedKey scheme).
 * @param credentials - The account name and base64 key.
 * @param request - The request to sign; its headers must already hold `x-ms-date` and `x-ms-version`.
 * @returns The `Authorization` header value: `SharedKey <account>:<signature>`.
 */
export function signSharedKey(
  credentials: AzureStorageCredentials,
  request: SharedKeyRequest,
): string {
  const signature = hmacBase64(
    credentials.accountKey,
    sharedKeyStringToSign(credentials.accountName, request),
  )
  return `SharedKey ${credentials.accountName}:${signature}`
}

/**
 * Builds the string-to-sign of a blob service SAS for signed version 2020-12-06 and later
 * (`2023-11-03` here): permissions, start, expiry, `/blob/<account>/<container>/<blob>`, the
 * empty identifier/IP fields, protocol, version, resource `b`, the empty snapshot and encryption
 * scope fields, then the five response-header overrides (`rscc`, `rscd`, `rsce`, `rscl`, `rsct`).
 * @param accountName - The storage account name.
 * @param input - What the SAS grants.
 * @returns The exact string Azure recomputes on its side.
 */
export function blobSasStringToSign(accountName: string, input: BlobSasInput): string {
  return [
    input.permissions,
    input.startsOn ? sasTime(input.startsOn) : '',
    sasTime(input.expiresOn),
    `/blob/${accountName}/${input.container}/${input.blobName}`,
    '',
    '',
    input.protocol ?? '',
    AZURE_STORAGE_API_VERSION,
    'b',
    '',
    '',
    '',
    input.contentDisposition ?? '',
    '',
    '',
    input.contentType ?? '',
  ].join('\n')
}

/**
 * Builds a signed blob service SAS query string (no leading `?`). Every value is
 * percent-encoded, so a base64 signature's `+` and a filename's spaces survive the URL.
 * @param credentials - The account name and base64 key.
 * @param input - What the SAS grants.
 * @returns The query string to append to the blob URL.
 */
export function buildBlobSasQuery(
  credentials: AzureStorageCredentials,
  input: BlobSasInput,
): string {
  const signature = hmacBase64(
    credentials.accountKey,
    blobSasStringToSign(credentials.accountName, input),
  )
  const entries: Array<[string, string | undefined]> = [
    ['sv', AZURE_STORAGE_API_VERSION],
    ['st', input.startsOn ? sasTime(input.startsOn) : undefined],
    ['se', sasTime(input.expiresOn)],
    ['sr', 'b'],
    ['sp', input.permissions],
    ['spr', input.protocol],
    ['rscd', input.contentDisposition],
    ['rsct', input.contentType],
    ['sig', signature],
  ]
  return entries
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '')
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&')
}
