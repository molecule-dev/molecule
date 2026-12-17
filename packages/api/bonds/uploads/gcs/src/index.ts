/**
 * Google Cloud Storage upload provider for molecule.dev.
 *
 * Streams uploads into a Cloud Storage bucket and serves them back, through the JSON API with the
 * global `fetch` and `node:crypto` — no Google SDK.
 *
 * @remarks
 * Bond this as the uploads provider (see `@molecule/api-uploads` for the handler pattern and the
 * own-every-file / validate rules). Config is all ENV, server-side: `GCS_BUCKET` plus
 * `GCS_SERVICE_ACCOUNT_JSON` (or `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY`). Optional:
 * `GCS_BASE_URL` (an emulator or private endpoint) and `GCS_PROJECT_ID` (billed as `userProject`,
 * only for a Requester Pays bucket). Everything is read at each request, never at import.
 *
 * - **Grant the service account the Storage Object User role on the bucket** (or a custom role
 *   with `storage.objects.create`, `get`, `delete` and `list`). It needs no bucket-level role:
 *   `ping()` and the missing-bucket check use a one-object list, not a bucket metadata read.
 * - **A service account KEY is required.** The bond signs its own JWT and signed URLs with the
 *   key's private key; it does not read Application Default Credentials or the GCE/Cloud Run
 *   metadata server. A missing key or bucket throws `configNotConfiguredError` (503) naming the
 *   exact variable; a malformed key file's JSON is reported without echoing any of it.
 * - **Keep the bucket PRIVATE** (public access prevention on, uniform bucket-level access).
 *   Serve files THROUGH your API (`getFile`, scoped to the owner, sent with `sendUpload`) or
 *   hand out a short-lived `getSignedUrl(id)`; never make an object public to "make it load".
 * - **Every object is stored with `Content-Disposition: attachment`**, and `getSignedUrl()`
 *   always downloads (`filename` only names the download): a stored HTML/SVG file can never
 *   render from a raw or signed URL. To show an image inline, serve it through your API with
 *   `sendUpload(res, stream, { inline: true, type })`. There are no signed WRITE URLs: a
 *   browser upload goes through `receiveUploads()` so its size and type are checked.
 * - **Blocked MIME types.** The core's `isBlockedUploadType()` rule refuses HTML, SVG,
 *   JavaScript and XML types: `receiveUploads()` answers 415, and a direct `upload()` call gets
 *   an `UploadRefusedError` through `onError`. Pass `receiveUploads({ allowActiveTypes: true })`
 *   only on routes that serve their files as downloads through `sendUpload()`.
 * - **One request per upload, never an overwrite.** The file streams in a single multipart
 *   request (`uploadType=multipart`, chunked) with `ifGenerationMatch=0`, so the object exists
 *   only once the whole body arrived. A request cut off midway (abort, a source error, a file
 *   over the parser's size limit) leaves nothing in the bucket: no lifecycle rule for leftover
 *   parts is needed. An interrupted upload restarts from zero.
 * - **Over the size limit, nothing is stored.** busboy truncates a file at its limit and then
 *   ends it normally; the bond stops the request on the `'limit'` event first, and `onError`
 *   gets an `UploadRefusedError` with status 413.
 * - **Aborting rejects `uploadPromise` with `UploadAbortedError`** (from `@molecule/api-uploads`)
 *   without calling `onError`. Await `abortUpload(file)`: an object that finished writing while
 *   the abort was on its way is deleted before it resolves.
 * - **`keyPrefix` is part of the id.** `createProvider({ bucket, keyPrefix: 'backups/' })`
 *   returns ids like `backups/<uuid>`; pass the full id back. `getFile`/`headFile`/`deleteFile`/
 *   `getSignedUrl` accept only this provider's prefix followed by a lowercase v4 UUID (within
 *   Cloud Storage's 1,024-byte name limit); any other id is treated as missing without contacting
 *   the bucket. `listFiles()` skips objects the provider did not write, so a page can be short.
 * - **A missing object and a missing bucket are both 404s.** After a 404 the bond lists one
 *   object to tell them apart: a missing object resolves `null` (`getFile`, `headFile`) or
 *   succeeds (`deleteFile`, idempotent); a missing bucket throws a `GcsApiError` with
 *   `code: 'bucketNotFound'`.
 * - **Vendor errors are `GcsApiError`** (`status`, `code`, `body`), deliberately not tagged with
 *   `statusCode`/`errorKey`: a 403 means the service account lacks a role, not that the caller
 *   is forbidden, so the API answers 500. Every vendor failure is reported with
 *   `trackBondFailure` (bond `uploads-gcs`) before it is thrown.
 * - **OAuth2 tokens are cached** per credential set until a minute before they expire, and
 *   concurrent requests share one token exchange; a 401 drops the cached token. Rotating the key
 *   in the environment takes effect on the next request.
 * - **`GCS_BASE_URL`** points every request (and signed URL) at an emulator such as
 *   fake-gcs-server; the token exchange still goes to the key file's `token_uri`
 *   (`https://oauth2.googleapis.com/token` by default).
 * - **Behind an egress proxy**, requests go through Node's global `fetch`: start Node with
 *   `NODE_USE_ENV_PROXY=1` so `HTTPS_PROXY`/`NO_PROXY` apply, and allowlist
 *   `storage.googleapis.com` and `oauth2.googleapis.com`.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-uploads'
 * import { createProvider, provider } from '@molecule/api-uploads-gcs'
 *
 * // Default store: config is env-only, server-side (GCS_BUCKET + GCS_SERVICE_ACCOUNT_JSON).
 * setProvider(provider)
 *
 * // A second, independent store: backups in their own bucket and storage class.
 * const backups = createProvider({
 *   bucket: 'my-app-backups',
 *   keyPrefix: 'nightly/',
 *   storageClass: 'NEARLINE',
 * })
 *
 * const { files } = await backups.listFiles({ maxResults: 100 })
 * for (const file of files) console.log(file.id, file.bytes, file.lastModified)
 *
 * // A 5-minute download link for one stored file: always a download, never shown inline.
 * if (files.length > 0) {
 *   const url = await backups.getSignedUrl(files[0].id, {
 *     expiresInSeconds: 300,
 *     filename: 'backup.sql.gz',
 *   })
 *   console.log(url)
 * }
 * ```
 *
 * @module
 */

export * from './auth.js'
export * from './browser-guard.js'
export * from './lifecycle.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signing.js'
export * from './transport.js'
export * from './types.js'
