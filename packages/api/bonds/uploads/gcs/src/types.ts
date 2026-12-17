/**
 * Type definitions for the Google Cloud Storage upload provider.
 *
 * @module
 */

import type { UploadedFile } from '@molecule/api-uploads'

export type { FileInfo, UploadedFile } from '@molecule/api-uploads'

/**
 * A file uploaded to Google Cloud Storage: the core {@link UploadedFile} plus the handle that
 * cancels the upload while it is still writing.
 */
export interface File extends UploadedFile {
  /**
   * Cancels the in-progress upload and waits for it to settle. Removed once the upload settles.
   */
  abort?: () => Promise<void>
}

/**
 * The fields of a Google Cloud service account key file (the JSON downloaded from IAM → Service
 * Accounts → Keys) that this bond reads. Other fields are ignored.
 */
export interface GcsServiceAccount {
  /** Always `service_account` for a key file. */
  type?: string
  /** The project the service account belongs to. Not used for requests. */
  project_id?: string
  /** The service account's email: the JWT issuer and the signed URL credential. */
  client_email?: string
  /** The PEM-encoded RSA private key that signs the JWT and signed URLs. */
  private_key?: string
  /** The OAuth2 token endpoint. Defaults to `https://oauth2.googleapis.com/token`. */
  token_uri?: string
}

/**
 * Explicit service account credentials for one store, passed to `createProvider()`.
 */
export interface GcsCredentials {
  /** The service account's email (`client_email` in the key file). */
  clientEmail: string
  /** The PEM-encoded private key (`private_key` in the key file); literal `\n` escapes are accepted. */
  privateKey: string
  /** The OAuth2 token endpoint. Defaults to `https://oauth2.googleapis.com/token`. */
  tokenUri?: string
}

/**
 * Configuration for one Cloud Storage store, passed to `createProvider()`.
 *
 * Only `bucket` is required. With neither `credentials` nor `serviceAccountJson`, the
 * `GCS_SERVICE_ACCOUNT_JSON` (or `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY`) environment variables are
 * read at each call; with no `baseUrl`, `GCS_BASE_URL` (or the public endpoint) is. Nothing else is
 * read from the environment — use `configFromEnv()` for the configuration the default `provider`
 * uses.
 */
export interface GcsUploadsConfig {
  /** The bucket every object of this store is written to and read from. */
  bucket: string

  /** Service account credentials for this store. Take precedence over `serviceAccountJson`. */
  credentials?: GcsCredentials

  /** A service account key file's full JSON, for this store. */
  serviceAccountJson?: string

  /**
   * The Cloud Storage endpoint (an emulator such as fake-gcs-server, or a private endpoint).
   *
   * @default process.env.GCS_BASE_URL || 'https://storage.googleapis.com'
   */
  baseUrl?: string

  /**
   * Prefix prepended to every object name this store mints (e.g. `backups/`). The id returned by
   * `upload()` includes it, so ids stay opaque: pass them back to `getFile`/`deleteFile`/`headFile`
   * unchanged.
   */
  keyPrefix?: string

  /**
   * Storage class set on every upload (`STANDARD`, `NEARLINE`, `COLDLINE`, `ARCHIVE`). When unset
   * the bucket's default class applies.
   */
  storageClass?: string

  /**
   * The project billed for each request, for a bucket with Requester Pays on (sent as
   * `userProject`). Leave unset for a normal bucket: the caller then needs no billing permission.
   */
  userProject?: string

  /**
   * Milliseconds to wait for a metadata, delete, list or token request, and for a download's
   * response headers. An upload's body and a download's body are not time-limited.
   *
   * @default 60000
   */
  requestTimeoutMs?: number
}

/**
 * Metadata of a stored object, as returned by `headFile()`.
 */
export interface GcsFileHead {
  /** Object size in bytes. */
  bytes: number
  /** The object's ETag, when the store returns one. */
  etag?: string
  /** The object's generation (its version number), when the store returns one. */
  generation?: string
  /** The object's stored content type, when it has one. */
  contentType?: string
  /** When the object was last written, when the store returns it. */
  lastModified?: Date
}

/**
 * One object listed by `listFiles()`.
 */
export interface GcsListedFile extends GcsFileHead {
  /** The file id (the full object name, `keyPrefix` included), as `upload()` returned it. */
  id: string
}

/**
 * Paging options for `listFiles()`.
 */
export interface GcsListOptions {
  /**
   * The most objects the store returns for this page (1–1000). Objects this provider did not
   * write are skipped afterwards, so a page can hold fewer files.
   *
   * @default 1000
   */
  maxResults?: number
  /** The `nextPageToken` of the previous page. */
  pageToken?: string
}

/**
 * One page of `listFiles()`.
 */
export interface GcsListResult {
  /** The files on this page that this provider wrote (ids `getFile`/`deleteFile` accept). */
  files: GcsListedFile[]
  /** Pass to the next `listFiles()` call; absent on the last page. */
  nextPageToken?: string
}

/**
 * Options for `getSignedUrl()`.
 */
export interface GcsSignedUrlOptions {
  /**
   * Seconds the URL stays valid (1–604800, Cloud Storage's 7-day maximum).
   *
   * @default 900
   */
  expiresInSeconds?: number
  /**
   * The name the browser saves the download under. The URL always serves the file as an
   * attachment; a signed URL never shows a file inline.
   */
  filename?: string
}

/**
 * The parsed error body of a Cloud Storage (or OAuth2 token endpoint) error response.
 */
export interface GcsErrorBody {
  /** The HTTP status Cloud Storage reported in the body, when present. */
  code?: number
  /** The human-readable message. */
  message?: string
  /** The machine-readable reason (`notFound`, `forbidden`, `invalid_grant`, …), when present. */
  reason?: string
}
