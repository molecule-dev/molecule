/**
 * Type definitions for the uploads core interface.
 *
 * @module
 */

/**
 * Properties describing an uploading/uploaded file.
 */
export interface UploadedFile {
  /**
   * The unique file identifier.
   */
  id: string

  /**
   * The file's fieldname from the form.
   * `getUploads(req, fieldname)` returns the files sent in it.
   */
  fieldname: string

  /**
   * The original filename - e.g., `some-image.jpg`.
   */
  filename: string

  /**
   * The file's encoding - e.g., `binary`.
   */
  encoding: string

  /**
   * The file's mimetype - e.g., `image/jpeg`.
   */
  mimetype: string

  /**
   * The file's size in bytes.
   */
  size: number

  /**
   * The source stream (available during upload).
   */
  stream?: NodeJS.ReadableStream

  /**
   * A promise that resolves when the upload completes.
   */
  uploadPromise?: Promise<void>

  /**
   * Whether the upload has completed.
   */
  uploaded: boolean

  /**
   * The URL/location of the uploaded file (if available).
   */
  location?: string

  /**
   * Raw bytes of the uploaded file when `receiveUploads({ storage: 'memory' })`
   * buffers uploads in memory instead of streaming to the bonded upload provider.
   */
  buffer?: Buffer
}

/**
 * Information about a file being uploaded.
 *
 * This interface is provider-agnostic. Implementations using busboy
 * or other multipart parsers should adapt to this interface.
 */
export interface FileInfo {
  /**
   * The original filename - e.g., `some-image.jpg`. `undefined` when the client sent none (busboy
   * types it `string | undefined`: a part counts as a file by its `application/octet-stream`
   * type alone), so a multipart parser's info is passed as it is.
   */
  filename: string | undefined

  /**
   * The file's encoding - e.g., `7bit`, `binary`.
   */
  encoding: string

  /**
   * The file's MIME type - e.g., `image/jpeg`.
   */
  mimeType: string

  /**
   * Store the file even when its type is one a browser runs (`BLOCKED_UPLOAD_TYPES`).
   * {@link receiveUploads} sets it for a route created with `allowActiveTypes: true`; every provider
   * refuses such a file without it.
   */
  allowActiveTypes?: boolean
}

/**
 * Callback invoked by the multipart parser for each incoming file. Implementations
 * pipe the stream to a storage backend and return an `UploadedFile` descriptor.
 *
 * @param fieldname - The form field name the file was submitted under.
 * @param stream - The readable stream of file data.
 * @param info - Metadata about the file (filename, encoding, MIME type).
 * @param onError - Callback to invoke if a stream error occurs during upload.
 */
export type UploadHandler = (
  fieldname: string,
  stream: NodeJS.ReadableStream,
  info: FileInfo,
  onError: (error: Error) => void,
) => UploadedFile

/**
 * Callback invoked to abort an in-progress upload and clean up any
 * partially written data in the storage backend.
 *
 * @remarks
 * An abort is neither a success nor a failure — it must be distinguishable from both.
 * A conforming implementation, for a `file` whose `uploadPromise` is still pending:
 *
 * - MUST reject `uploadPromise` with an `UploadAbortedError` (exported from this
 *   package). Never resolve it — a resolved `uploadPromise` after abort tells the
 *   caller the file exists in storage when it does not, which can leave a DB row
 *   pointing at a deleted file.
 * - MUST NOT invoke the `upload()` call's `onError` callback for the abort itself —
 *   an intentional cancel is not a transport/storage failure and must not be
 *   reported as one.
 *
 * This contract must hold identically across every provider bonded to this category
 * — swapping providers must never change what a consumer observes on abort.
 */
export type AbortHandler = (file: UploadedFile) => void | Promise<void>

/**
 * Callback invoked to permanently delete an uploaded file from storage.
 */
export type DeleteHandler = (id: string) => Promise<void>

/**
 * Callback invoked to retrieve a readable stream for an uploaded file. Resolves `null` when no
 * stored file has that id, whatever the id (a client's `../x` included), so a route answers 404.
 * Rejects only when the storage itself fails; an Express 5 route passes that to its error handler.
 */
export type GetFileHandler = (id: string) => Promise<NodeJS.ReadableStream | null>

/**
 * Upload provider interface.
 *
 * All upload providers must implement this interface.
 */
export interface UploadProvider {
  /**
   * Uploads a file from a stream.
   */
  upload: UploadHandler

  /**
   * Aborts an in-progress upload.
   */
  abortUpload: AbortHandler

  /**
   * Deletes a file.
   */
  deleteFile: DeleteHandler

  /**
   * Gets a file stream for reading: `null` when no stored file has that id (see
   * {@link GetFileHandler}). It carries the bytes only; keep the name and type from
   * `getUploads(req)` if the route serves them back.
   */
  getFile?: GetFileHandler

  /**
   * Proves the storage backend is reachable/writable with one cheap operation
   * (an S3 `HeadBucket`, a filesystem writability check), and REJECTS when it
   * is not. Optional providers (encrypted, mirror) delegate to the provider
   * they wrap and need not implement it.
   */
  ping?(): Promise<void>

  /**
   * Releases any client/connection the provider holds (e.g. an SDK client).
   */
  close?(): Promise<void>
}
