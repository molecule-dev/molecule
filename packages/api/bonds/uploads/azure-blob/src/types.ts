/**
 * Type definitions for the Azure Blob Storage upload provider.
 *
 * @module
 */

import type { UploadedFile } from '@molecule/api-uploads'

/**
 * Azure access tier sent as `x-ms-access-tier` on every upload. `Archive` blobs cannot be read
 * until rehydrated (a `getFile` on one fails with `409 BlobArchived`), so use it only for
 * write-once backups.
 */
export type AzureBlobAccessTier = 'Hot' | 'Cool' | 'Cold' | 'Archive'

/**
 * The shared-key credentials of one storage account: everything needed to sign a request or a
 * SAS URL.
 */
export interface AzureStorageCredentials {
  /** The storage account name (3-24 lowercase letters and digits). */
  accountName: string
  /** The account key, base64 as the Azure portal shows it. */
  accountKey: string
}

/**
 * Configuration for one Azure Blob container, passed to `createProvider()`.
 *
 * Nothing here is read from the environment — use `configFromEnv()` for the env-driven
 * configuration the default `provider` uses.
 */
export interface AzureBlobUploadsConfig extends AzureStorageCredentials {
  /** The container every blob of this store is written to and read from. */
  container: string

  /**
   * The blob service endpoint, without the container. Defaults to
   * `https://<accountName>.blob.core.windows.net`; set it for Azurite
   * (`http://127.0.0.1:10000/devstoreaccount1`), a sovereign cloud or a custom domain.
   */
  baseUrl?: string

  /**
   * Prefix prepended to every blob name this store mints (e.g. `backups/`). The id returned by
   * `upload()` includes it, so ids stay opaque: pass them back to `getFile`/`deleteFile`/
   * `headFile` unchanged. Segments may not be empty, `.` or `..`.
   */
  keyPrefix?: string

  /**
   * Bytes buffered per staged block. A stream shorter than one block is stored with a single
   * `Put Blob`; a longer one is staged block by block (`Put Block`) and committed with
   * `Put Block List`. Azure allows at most 50,000 blocks per blob, so the block size bounds the
   * largest blob: ~195 GiB at the default 4 MiB.
   *
   * @default 4194304
   */
  blockSizeBytes?: number

  /**
   * Milliseconds to wait for Azure to answer one request (until its response headers arrive,
   * including the time to send a block). A download's body is not limited by it.
   *
   * @default 60000
   */
  requestTimeoutMs?: number

  /** Access tier of every uploaded blob. When unset the account's default tier applies. */
  accessTier?: AzureBlobAccessTier
}

/**
 * The fields of an Azure Storage connection string this bond reads. Every field is optional:
 * a connection string may carry only some of them.
 */
export interface AzureStorageConnectionString {
  /** `AccountName`. */
  accountName?: string
  /** `AccountKey`. */
  accountKey?: string
  /** `BlobEndpoint`. */
  blobEndpoint?: string
  /** `DefaultEndpointsProtocol` (`https` or `http`). */
  defaultEndpointsProtocol?: string
  /** `EndpointSuffix` (e.g. `core.windows.net`, `core.chinacloudapi.cn`). */
  endpointSuffix?: string
  /** `SharedAccessSignature` — read only to explain that it cannot sign requests. */
  sharedAccessSignature?: string
  /** `UseDevelopmentStorage=true`. */
  useDevelopmentStorage?: boolean
}

/**
 * Azure-uploaded file extending the core `UploadedFile` with its abort capability.
 */
export interface AzureBlobFile extends UploadedFile {
  /**
   * Aborts the in-progress upload and removes what reached Azure.
   */
  abort?: () => Promise<void>
}

/**
 * Metadata of a stored blob, as returned by `headFile()`.
 */
export interface AzureBlobFileHead {
  /** Blob size in bytes. */
  bytes: number
  /** The blob's ETag, when Azure returns one. */
  etag?: string
  /** When the blob was last written, when Azure returns it. */
  lastModified?: Date
}

/**
 * Options of `getPresignedUrl()`. They mirror `sendUpload()` from `@molecule/api-uploads`: by
 * default the URL downloads the file as `application/octet-stream`.
 */
export interface AzureBlobPresignOptions {
  /**
   * Seconds until the URL stops working, at most 604,800 (7 days).
   *
   * @default 900
   */
  expiresInSeconds?: number

  /** The name the browser saves the file under (the stored `filename`); cut to 200 characters. */
  filename?: string

  /**
   * Show the file in the browser rather than download it. Honoured only when `type` is an
   * image, plain text, audio or video type (`isInlineUploadType`); any other file still downloads.
   */
  inline?: boolean

  /** The stored type (`file.mimetype`). Sent only for an inline file. */
  type?: string
}

/**
 * The error details Azure returns in the `x-ms-error-code` header and the XML error body.
 */
export interface AzureBlobErrorBody {
  /** Azure's error code (e.g. `BlobNotFound`, `ContainerNotFound`, `AuthenticationFailed`). */
  code?: string
  /** Azure's human-readable message. */
  message?: string
}
