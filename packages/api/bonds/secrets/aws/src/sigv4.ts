/**
 * AWS Signature Version 4 request signing with `node:crypto` — no SDK.
 *
 * Internal to this package: the barrel does not re-export it.
 *
 * @see https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
 *
 * @module
 */

import { createHash, createHmac } from 'node:crypto'

/** The SigV4 signing algorithm name. */
const ALGORITHM = 'AWS4-HMAC-SHA256'

/** Static AWS credentials. */
export interface AwsCredentials {
  /** IAM access key ID. */
  readonly accessKeyId: string
  /** IAM secret access key. */
  readonly secretAccessKey: string
  /** Session token of temporary (STS) credentials. */
  readonly sessionToken?: string
}

/** One request to sign. */
export interface AwsSignInput {
  /** HTTP method. */
  readonly method: string
  /** Absolute request URL; its host (and any non-default port) is signed. */
  readonly url: string
  /** Headers to send and sign (do not include `Host`; it comes from `url`). */
  readonly headers: Readonly<Record<string, string>>
  /** The exact request body. */
  readonly body: string
  /** Credentials to sign with. */
  readonly credentials: AwsCredentials
  /** Region in the credential scope. */
  readonly region: string
  /** Service in the credential scope (`secretsmanager`). */
  readonly service: string
  /** Signing time. */
  readonly date: Date
}

/**
 * Hex SHA-256 digest of a UTF-8 string.
 * @param data - The input.
 * @returns The lowercase hex digest.
 */
const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex')

/**
 * HMAC-SHA256 of a UTF-8 string.
 * @param key - The HMAC key.
 * @param data - The input.
 * @returns The raw digest.
 */
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest()

/**
 * Percent-encodes a string the way SigV4 requires: RFC 3986 unreserved
 * characters (`A-Z a-z 0-9 - _ . ~`) stay, everything else becomes `%XX`.
 * @param value - The raw string.
 * @returns The encoded string.
 */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Builds the canonical URI for a non-S3 service: dot and empty segments are
 * normalized away and each segment of the (already once-encoded) path is
 * encoded again.
 * @param pathname - The URL's encoded pathname.
 * @returns The canonical URI.
 */
function canonicalUri(pathname: string): string {
  const segments: string[] = []
  for (const segment of pathname.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(encodeRfc3986(segment))
  }
  const trailing = segments.length > 0 && pathname.endsWith('/') ? '/' : ''
  return `/${segments.join('/')}${trailing}`
}

/**
 * Builds the canonical query string: encoded name/value pairs sorted by name,
 * then value.
 * @param params - The URL's query parameters.
 * @returns The canonical query string (empty when there are none).
 */
function canonicalQuery(params: URLSearchParams): string {
  return [...params]
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .sort(([nameA, valueA], [nameB, valueB]) =>
      nameA === nameB ? (valueA < valueB ? -1 : valueA > valueB ? 1 : 0) : nameA < nameB ? -1 : 1,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
}

/**
 * Formats the signing time as SigV4's basic ISO 8601 timestamp.
 * @param date - The signing time.
 * @returns The timestamp, such as `20150830T123600Z`.
 */
function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

/**
 * Signs one request with AWS Signature Version 4.
 *
 * Every header passed in is signed, together with `host` (from `url`),
 * `x-amz-date` and, for temporary credentials, `x-amz-security-token`.
 *
 * @param input - The request, credentials, credential scope and signing time.
 * @returns The headers to send: the input headers plus `X-Amz-Date`,
 *   `X-Amz-Security-Token` (when a session token is set) and `Authorization`.
 */
export function signAwsRequest(input: AwsSignInput): Record<string, string> {
  const url = new URL(input.url)
  const timestamp = amzDate(input.date)
  const day = timestamp.slice(0, 8)
  const headers: Record<string, string> = { ...input.headers, 'X-Amz-Date': timestamp }
  if (input.credentials.sessionToken) {
    headers['X-Amz-Security-Token'] = input.credentials.sessionToken
  }

  const canonical = new Map<string, string>([['host', url.host]])
  for (const [name, value] of Object.entries(headers)) {
    canonical.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }
  const names = [...canonical.keys()].sort()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    names.map((name) => `${name}:${canonical.get(name)}\n`).join(''),
    signedHeaders,
    sha256Hex(input.body),
  ].join('\n')

  const scope = `${day}/${input.region}/${input.service}/aws4_request`
  const stringToSign = [ALGORITHM, timestamp, scope, sha256Hex(canonicalRequest)].join('\n')
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, day), input.region), input.service),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  headers.Authorization =
    `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`
  return headers
}
