/**
 * Azure Blob Storage upload provider for molecule.dev.
 *
 * Streams uploads into block blobs in one private container over the Blob service REST API
 * (global `fetch`, SharedKey signing, zero SDK dependencies). Config is all ENV, server-side:
 * `AZURE_STORAGE_CONNECTION_STRING` (the portal's key1 connection string) OR
 * `AZURE_STORAGE_ACCOUNT_NAME` + `AZURE_STORAGE_ACCOUNT_KEY`, plus `AZURE_STORAGE_CONTAINER`
 * (always required). `AZURE_STORAGE_BASE_URL` points it at Azurite
 * (`http://127.0.0.1:10000/devstoreaccount1`) or a custom endpoint. Persist `file.id` (the blob
 * name), never `file.location`: the container is private, so its plain URL answers 403. Serve a
 * file through your API with `getFile(id)` + `sendUpload()`, or hand out a short-lived
 * `provider.getPresignedUrl(id)`.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-uploads'
 * import { provider } from '@molecule/api-uploads-azure-blob'
 *
 * // Default store: config is env-only, server-side — see the description for the variables.
 * setProvider(provider)
 *
 * // A browser-openable download link for a stored file, valid for 5 minutes (read-only SAS).
 * const url = provider.getPresignedUrl('0f8fad5b-d9cb-469f-a165-70867728950e', {
 *   expiresInSeconds: 300,
 *   filename: 'report.pdf',
 * }) // null for an id this provider never minted
 * ```
 *
 * @example
 * ```typescript
 * import { createProvider } from '@molecule/api-uploads-azure-blob'
 *
 * // A second, independent store (e.g. backups in another account), beside the default provider.
 * const backups = createProvider({
 *   accountName: process.env.BACKUP_AZURE_ACCOUNT_NAME ?? '',
 *   accountKey: process.env.BACKUP_AZURE_ACCOUNT_KEY ?? '',
 *   container: 'nightly-backups',
 *   keyPrefix: 'db/',
 *   accessTier: 'Cool',
 * })
 *
 * const head = await backups.headFile('db/0f8fad5b-d9cb-469f-a165-70867728950e') // { bytes, etag, lastModified } | null
 * await backups.ping() // rejects when the key or the container is wrong
 * ```
 *
 * @remarks
 * Bond this as the uploads provider (see `@molecule/api-uploads` for the handler pattern and the
 * own-every-file / validate rules).
 *
 * - **Keep the container PRIVATE** (access level Private, and "Allow Blob anonymous access" off
 *   on the account). A public container leaks every user's files to anyone with a URL.
 * - **The account key is full control of the whole storage account.** Server-only, never in the
 *   browser: the browser uploads to YOUR API, which streams to Azure. Rotate it with key2.
 * - **Connection strings:** it must carry `AccountName` and `AccountKey` — a SAS-only connection
 *   string cannot sign requests or SAS URLs (set `AZURE_STORAGE_ACCOUNT_KEY` beside it), and
 *   `UseDevelopmentStorage=true` is refused: paste Azurite's full connection string instead. A
 *   connection string's `BlobEndpoint` / `EndpointSuffix` (sovereign clouds) is honoured;
 *   `AZURE_STORAGE_BASE_URL` overrides both.
 * - **`createProvider(config)` validates eagerly** (account name, base64 key, container name
 *   3-63 lowercase letters/digits/hyphens, endpoint, `keyPrefix`) and reads nothing from the
 *   environment. `configFromEnv()` returns what the default `provider` uses.
 * - **`keyPrefix` is part of the id.** An instance with `keyPrefix: 'backups/'` returns ids like
 *   `backups/<uuid>`; pass the full id back. Ids are accepted only as the prefix plus a lowercase
 *   v4 UUID — anything else (`../x` included) is treated as missing without contacting Azure.
 * - **Uploads stream in blocks.** A file smaller than one block (`blockSizeBytes`, 4 MiB by
 *   default) is one `Put Blob`; a larger one is staged with `Put Block` and committed with
 *   `Put Block List`, holding about one block in memory. Azure allows 50,000 blocks per blob
 *   (~195 GiB at 4 MiB): raise `blockSizeBytes` for larger files.
 * - **Every blob is stored with `Content-Disposition: attachment`** and the declared type, so a
 *   browser that opens a blob URL downloads it instead of running it. The core's blocked types
 *   (HTML, SVG, JavaScript, XML) are refused with 415 unless the route passes
 *   `allowActiveTypes: true`.
 * - **`getUrl(id)` is the plain blob URL** (what `file.location` holds) and answers 403 on a
 *   private container. **`getPresignedUrl(id, { expiresInSeconds?, filename?, inline?, type? })`**
 *   signs a read-only service SAS for that one blob (15 minutes by default, at most 7 days). It
 *   downloads as `application/octet-stream` unless `inline: true` with an image, plain text,
 *   audio or video `type`, exactly like `sendUpload()`. It does not check the blob exists, and it
 *   cannot be revoked before it expires except by rotating the account key — keep it short.
 * - **A file cut at the parser's size limit is never committed**: `onError` gets an
 *   `UploadRefusedError` (413) and what was staged is removed.
 * - **Aborting an upload rejects `uploadPromise` with `UploadAbortedError`** (from
 *   `@molecule/api-uploads`) without calling `onError`, cancels the request in flight, and
 *   removes what reached Azure (an empty `Put Blob` drops staged blocks, then `Delete Blob`).
 *   Await `abortUpload(file)` before deleting the file's row. Blocks staged by a process that was
 *   killed mid-upload stay uncommitted (invisible) until Azure discards them after 7 days.
 * - **`getFile`/`headFile` resolve `null` only for `BlobNotFound`**; a missing container, a wrong
 *   key (`403 AuthenticationFailed`) or an outage throws `AzureBlobApiError` (`status`, `code`,
 *   `body`), deliberately not mapped to the API's response status, and is reported through
 *   `trackBondFailure`. `deleteFile` of a blob that is already gone resolves.
 * - **Clock skew:** Azure rejects a SharedKey request whose `x-ms-date` is more than 15 minutes
 *   off (`403 AuthenticationFailed`); keep the server clock synced.
 * - **Egress:** requests go to `<account>.blob.core.windows.net` (or your endpoint) with
 *   redirects refused; allowlist that host on a firewall or proxy.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './config.js'
export * from './lifecycle.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signing.js'
export * from './transport.js'
export * from './types.js'
