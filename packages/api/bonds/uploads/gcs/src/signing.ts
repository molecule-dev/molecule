/**
 * Cloud Storage V4 signed URLs (`GOOG4-RSA-SHA256`), signed with the service account's key
 * through `node:crypto`.
 *
 * @see https://cloud.google.com/storage/docs/access-control/signing-urls-manually
 *
 * @module
 */

import { createHash } from 'node:crypto'

/** The longest a V4 signed URL may stay valid: 7 days, in seconds. */
export const GCS_SIGNED_URL_MAX_EXPIRES_SECONDS = 604_800

/** How long a signed URL stays valid when no expiry is given: 15 minutes, in seconds. */
export const GCS_SIGNED_URL_DEFAULT_EXPIRES_SECONDS = 900

/** The V4 signing algorithm name. */
const ALGORITHM = 'GOOG4-RSA-SHA256'

/**
 * Percent-encodes a value the way V4 signing requires (RFC 3986: every byte but the unreserved
 * `A-Z a-z 0-9 - . _ ~`).
 * @param value - The raw value.
 * @returns The encoded value.
 */
export const rfc3986Encode = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )

/**
 * Encodes an object name for a URL path: each `/`-separated segment percent-encoded, the
 * slashes kept.
 * @param name - The object name.
 * @returns The encoded path segment.
 */
export const encodeObjectPath = (name: string): string =>
  name.split('/').map(rfc3986Encode).join('/')

/**
 * What a V4 signed URL is built from.
 */
export interface V4SignedUrlInput {
  /** The Cloud Storage endpoint (`https://storage.googleapis.com`); its origin is used. */
  baseUrl: string
  /** The bucket. */
  bucket: string
  /** The object name; omitted to sign the bucket itself. */
  objectName?: string
  /**
   * The HTTP method the URL is valid for. Read methods only: a signed write URL would let a
   * browser store a file past `receiveUploads()`' size and type checks.
   */
  method: 'GET' | 'HEAD'
  /** The service account's email (the credential). */
  clientEmail: string
  /** Seconds the URL stays valid. */
  expiresInSeconds: number
  /** The signing time. */
  now: Date
  /** Extra query parameters to sign in (`response-content-disposition`, …). */
  queryParameters?: Record<string, string>
  /**
   * Signs the string to sign with the service account's key (RSASSA-PKCS1-v1_5 + SHA-256).
   * @param stringToSign - The V4 string to sign.
   * @returns The signature bytes.
   */
  sign: (stringToSign: string) => Buffer
}

/**
 * A built V4 signed URL, with the intermediate strings Cloud Storage recomputes to verify it.
 */
export interface V4SignedUrl {
  /** The signed URL. */
  url: string
  /** The canonical request that was hashed. */
  canonicalRequest: string
  /** The string that was signed. */
  stringToSign: string
}

/**
 * Builds a V4 signed URL (path-style, `host` the only signed header, `UNSIGNED-PAYLOAD`).
 * @param input - The bucket, object, method, credential, expiry and signer.
 * @returns The URL plus the canonical request and string to sign.
 */
export function createV4SignedUrl(input: V4SignedUrlInput): V4SignedUrl {
  const base = new URL(input.baseUrl)
  const datetime = input.now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const scope = `${datetime.slice(0, 8)}/auto/storage/goog4_request`
  const path =
    input.objectName === undefined
      ? `/${rfc3986Encode(input.bucket)}`
      : `/${rfc3986Encode(input.bucket)}/${encodeObjectPath(input.objectName)}`

  const query = Object.entries({
    ...input.queryParameters,
    'X-Goog-Algorithm': ALGORITHM,
    'X-Goog-Credential': `${input.clientEmail}/${scope}`,
    'X-Goog-Date': datetime,
    'X-Goog-Expires': String(input.expiresInSeconds),
    'X-Goog-SignedHeaders': 'host',
  })
    .map(([key, value]) => [rfc3986Encode(key), rfc3986Encode(value)] as const)
    // Byte order of the encoded keys (all ASCII after encoding), as the canonical form requires.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')

  const canonicalRequest = [
    input.method,
    path,
    query,
    `host:${base.hostname}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = [
    ALGORITHM,
    datetime,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')
  const signature = input.sign(stringToSign).toString('hex')
  return {
    url: `${base.origin}${path}?${query}&X-Goog-Signature=${signature}`,
    canonicalRequest,
    stringToSign,
  }
}
