/**
 * AWS Signature Version 4 request signing with `node:crypto` only.
 *
 * Implements the header-based SigV4 flow (canonical request → string to sign
 * → HMAC-SHA256 signing key chain → `Authorization` header) for a request
 * whose body is already serialized. No AWS SDK is involved.
 *
 * @module
 */

import { createHash, createHmac } from 'node:crypto'

/** The SigV4 signing algorithm identifier. */
export const AWS_SIGV4_ALGORITHM = 'AWS4-HMAC-SHA256'

/**
 * Credentials a request is signed with.
 */
export interface AwsCredentials {
  /** AWS access key ID. */
  accessKeyId: string

  /** AWS secret access key. */
  secretAccessKey: string

  /** Session token for temporary credentials (sent as `X-Amz-Security-Token`). */
  sessionToken?: string
}

/**
 * One request to sign.
 */
export interface AwsSignRequestInput {
  /** HTTP method, e.g. `POST`. */
  method: string

  /** The full request URL (its `host`, path and query are signed). */
  url: URL

  /** Headers to send AND sign besides `host`, `x-amz-date` and `x-amz-security-token`. */
  headers: Record<string, string>

  /** The exact request body that will be sent (`''` for none). */
  body: string

  /** AWS region the credential scope names, e.g. `us-east-1`. */
  region: string

  /** AWS service signing name, e.g. `sns`. */
  service: string

  /** The credentials to sign with. */
  credentials: AwsCredentials

  /** Signing time. Defaults to now. */
  date?: Date
}

/**
 * Lowercase hex SHA-256 digest.
 *
 * @param data - Text to hash (UTF-8).
 * @returns The hex digest.
 */
const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex')

/**
 * HMAC-SHA256.
 *
 * @param key - The HMAC key.
 * @param data - Text to authenticate (UTF-8).
 * @returns The raw MAC.
 */
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest()

/**
 * Percent-encodes a string per RFC 3986 (what SigV4 calls "URI encoding"):
 * every byte except `A-Z a-z 0-9 - _ . ~` becomes `%XX` with uppercase hex.
 *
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
 * Formats a date as the SigV4 `X-Amz-Date` timestamp (`YYYYMMDD'T'HHMMSS'Z'`).
 *
 * @param date - The signing time.
 * @returns The basic-format UTC timestamp.
 */
export function toAmzDate(date: Date): string {
  return date
    .toISOString()
    .replace(/[:-]/g, '')
    .replace(/\.\d{3}/, '')
}

/**
 * Derives the SigV4 signing key: `HMAC(HMAC(HMAC(HMAC("AWS4" + secret, date), region), service), "aws4_request")`.
 *
 * @param secretAccessKey - The AWS secret access key.
 * @param dateStamp - The `YYYYMMDD` credential-scope date.
 * @param region - The credential-scope region.
 * @param service - The credential-scope service.
 * @returns The derived signing key.
 */
export function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, service)
  return hmac(kService, 'aws4_request')
}

/**
 * Builds the SigV4 canonical URI from a URL path: each segment of the
 * already-encoded `pathname` is encoded again, as SigV4 requires for every
 * service except S3.
 *
 * @param pathname - The URL's `pathname`.
 * @returns The canonical URI.
 */
const canonicalUri = (pathname: string): string =>
  pathname ? pathname.split('/').map(encodeRfc3986).join('/') : '/'

/**
 * Builds the SigV4 canonical query string: parameters encoded per RFC 3986,
 * sorted by name, then by value.
 *
 * @param params - The URL's search params.
 * @returns The canonical query string (`''` when there are none).
 */
const canonicalQuery = (params: URLSearchParams): string =>
  [...params.entries()]
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .sort(([aName, aValue], [bName, bValue]) =>
      aName === bName ? (aValue < bValue ? -1 : aValue > bValue ? 1 : 0) : aName < bName ? -1 : 1,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join('&')

/**
 * Signs a request with AWS Signature Version 4.
 *
 * The returned headers are the caller's headers plus `X-Amz-Date`,
 * `X-Amz-Security-Token` (with a session token) and `Authorization`. `Host`
 * is signed from `url.host` but NOT returned: `fetch` sets it from the URL,
 * byte-for-byte what was signed.
 *
 * @param input - The request to sign.
 * @returns The headers to send.
 */
export function signAwsRequest(input: AwsSignRequestInput): Record<string, string> {
  const { method, url, body, region, service, credentials } = input
  const amzDate = toAmzDate(input.date ?? new Date())
  const dateStamp = amzDate.slice(0, 8)

  const outgoing: Record<string, string> = { ...input.headers, 'X-Amz-Date': amzDate }
  if (credentials.sessionToken) outgoing['X-Amz-Security-Token'] = credentials.sessionToken

  const signed = new Map<string, string>([['host', url.host]])
  for (const [name, value] of Object.entries(outgoing)) {
    signed.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }
  const names = [...signed.keys()].sort()
  const signedHeaders = names.join(';')
  const canonicalHeaders = names.map((name) => `${name}:${signed.get(name) ?? ''}\n`).join('')

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    sha256Hex(body),
  ].join('\n')

  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = [AWS_SIGV4_ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac(
    'sha256',
    deriveSigningKey(credentials.secretAccessKey, dateStamp, region, service),
  )
    .update(stringToSign, 'utf8')
    .digest('hex')

  outgoing.Authorization =
    `${AWS_SIGV4_ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`
  return outgoing
}
