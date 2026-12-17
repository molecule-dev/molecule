/**
 * AWS Signature Version 4 (`AWS4-HMAC-SHA256`) request signing with
 * `node:crypto` — the scheme every Bedrock Runtime request is authenticated
 * with, implemented without the AWS SDK.
 *
 * Follows the published algorithm
 * (https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html):
 * a canonical request (method, double-encoded path, sorted query, sorted
 * lowercase headers, signed-header list, SHA-256 of the body), a string to sign
 * over its hash and the credential scope, and an HMAC chain that derives the
 * signing key from the secret, date, region and service.
 *
 * @module
 */

import { createHash, createHmac } from 'node:crypto'

import type { BedrockCredentials } from './types.js'

/** The signing algorithm name, as it appears in the string to sign and the header. */
const ALGORITHM = 'AWS4-HMAC-SHA256'

/** One HTTP request to sign. */
export interface SigV4Request {
  /** HTTP method (`GET`, `POST`, …). */
  method: string
  /** The full URL the request is sent to. Its path must already be percent-encoded once. */
  url: string
  /** Headers that will be sent (and signed). Do not include `host`: it is taken from `url`. */
  headers: Record<string, string>
  /** The exact request body that will be sent; empty for a bodiless request. */
  body: string
}

/** What to sign a request with. */
export interface SigV4Options {
  /** The AWS credentials. A `sessionToken` is sent and signed as `x-amz-security-token`. */
  credentials: BedrockCredentials
  /** The region in the credential scope (`us-east-1`). */
  region: string
  /** The service in the credential scope (`bedrock`). */
  service: string
  /** The signing time; the current time when omitted. */
  date?: Date
}

/**
 * Percent-encode a string the way SigV4 requires (RFC 3986): every byte except
 * the unreserved characters `A-Z a-z 0-9 - _ . ~` becomes `%XX` in uppercase hex.
 * `encodeURIComponent` alone leaves `! ' ( ) *` unencoded, so those are added.
 *
 * @param value - The string to encode.
 * @returns The encoded string.
 */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Decode one already-encoded query component without turning `+` into a space
 * (SigV4 treats `+` literally), tolerating a malformed escape.
 *
 * @param value - The raw query component.
 * @returns The decoded component.
 */
function decodeQueryComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch (_error) {
    // Intentional: a malformed escape (`%zz`) is signed as the literal text,
    // which is also how the request goes out on the wire.
    return value
  }
}

/**
 * Build the canonical URI: the path normalized (empty and `.` segments
 * dropped, `..` resolved) and each segment percent-encoded AGAIN. Services
 * other than S3 sign the double-encoded path, so a model id `a:b` that travels
 * as `a%3Ab` is signed as `a%253Ab`.
 *
 * @param pathname - The URL's path, already encoded once.
 * @returns The canonical URI.
 */
function canonicalUri(pathname: string): string {
  const segments: string[] = []
  for (const segment of pathname.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(encodeRfc3986(segment))
  }
  if (segments.length === 0) return '/'
  return `/${segments.join('/')}${pathname.endsWith('/') ? '/' : ''}`
}

/**
 * Build the canonical query string: each name and value decoded, then
 * RFC 3986-encoded, sorted by name and then value.
 *
 * @param search - The URL's `search` (`?a=1&b=2`), possibly empty.
 * @returns The canonical query string.
 */
function canonicalQueryString(search: string): string {
  const query = search.startsWith('?') ? search.slice(1) : search
  if (!query) return ''
  const pairs: Array<[string, string]> = []
  for (const part of query.split('&')) {
    if (!part) continue
    const separator = part.indexOf('=')
    const name = separator === -1 ? part : part.slice(0, separator)
    const value = separator === -1 ? '' : part.slice(separator + 1)
    pairs.push([
      encodeRfc3986(decodeQueryComponent(name)),
      encodeRfc3986(decodeQueryComponent(value)),
    ])
  }
  pairs.sort(([nameA, valueA], [nameB, valueB]) =>
    nameA === nameB ? (valueA < valueB ? -1 : valueA > valueB ? 1 : 0) : nameA < nameB ? -1 : 1,
  )
  return pairs.map(([name, value]) => `${name}=${value}`).join('&')
}

/**
 * The SHA-256 of a UTF-8 string, hex-encoded.
 *
 * @param data - What to hash.
 * @returns The lowercase hex digest.
 */
function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

/**
 * HMAC-SHA256.
 *
 * @param key - The key.
 * @param data - The message.
 * @returns The raw MAC.
 */
function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

/**
 * Format the signing time as SigV4's `YYYYMMDDTHHMMSSZ` timestamp and its
 * `YYYYMMDD` date stamp (both UTC).
 *
 * @param date - The signing time.
 * @returns The timestamp and date stamp.
 */
function formatSigningTime(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

/**
 * Sign a request with AWS Signature Version 4.
 *
 * Every header passed in is signed, together with `host` (from the URL),
 * `x-amz-date` and — for temporary credentials — `x-amz-security-token`.
 * Signing is deterministic for a fixed `date`, so a request is signed again
 * for each retry (AWS rejects a signature more than 5 minutes old, and a host
 * clock that far off fails every request with `InvalidSignatureException`).
 *
 * @param request - The request to sign. Send exactly this method, URL and body.
 * @param options - Credentials, region, service and signing time.
 * @returns The headers to send: the request's own headers plus `x-amz-date`, `x-amz-security-token` (when a session token is set) and `authorization`. `host` is left to `fetch`.
 */
export function signAwsRequest(
  request: SigV4Request,
  options: SigV4Options,
): Record<string, string> {
  const { credentials, region, service } = options
  const url = new URL(request.url)
  const { amzDate, dateStamp } = formatSigningTime(options.date ?? new Date())

  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name.toLowerCase()] = value
  }
  headers['x-amz-date'] = amzDate
  if (credentials.sessionToken) headers['x-amz-security-token'] = credentials.sessionToken

  // Canonical headers: lowercase names, sorted, values trimmed with inner runs
  // of whitespace collapsed to one space. `host` is signed as fetch sends it.
  const canonical: Record<string, string> = { ...headers, host: url.host }
  const signedNames = Object.keys(canonical).sort()
  const canonicalHeaders = signedNames
    .map((name) => `${name}:${canonical[name].trim().replace(/\s+/g, ' ')}\n`)
    .join('')
  const signedHeaders = signedNames.join(';')

  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQueryString(url.search),
    canonicalHeaders,
    signedHeaders,
    sha256Hex(request.body),
  ].join('\n')

  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, dateStamp), region), service),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  headers.authorization =
    `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`
  return headers
}
