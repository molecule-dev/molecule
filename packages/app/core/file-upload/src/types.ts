/**
 * File upload provider interface and related types.
 *
 * Defines framework-agnostic contracts for file uploads with progress
 * tracking, validation, drag-and-drop, and multi-file support.
 *
 * @module
 */

import type { PickedFile } from '@molecule/app-filesystem'

// ---------------------------------------------------------------------------
// File Status
// ---------------------------------------------------------------------------

/** Possible states of a file during the upload lifecycle. */
export type FileUploadStatus =
  'idle' | 'preparing' | 'uploading' | 'processing' | 'complete' | 'error' | 'cancelled'

/** A browser file or a portable file selection the uploader can send. */
export type UploadSource = File | PickedFile

/**
 * Structured error thrown when a file upload receives a non-2xx HTTP response.
 */
export class UploadHttpError extends Error {
  /** HTTP status code returned by the server. */
  readonly status: number
  /** Optional server-provided error key (e.g. for i18n lookup). */
  readonly errorKey?: string
  /** Optional raw transport response object (`Response`, `XMLHttpRequest`, or `HttpResponse`). */
  readonly response?: unknown
  /** Optional parsed response body (JSON object or raw response text). */
  readonly data?: unknown

  /**
   * Creates a structured upload HTTP error.
   *
   * @param message - Human-readable error message.
   * @param status - HTTP status code.
   * @param options - Optional response metadata (`errorKey`, `response`, `data`).
   */
  constructor(
    message: string,
    status: number,
    options?: {
      errorKey?: string
      response?: unknown
      data?: unknown
    },
  ) {
    super(message)
    this.name = 'UploadHttpError'
    this.status = status
    if (options?.errorKey !== undefined) {
      this.errorKey = options.errorKey
    }
    if (options?.response !== undefined) {
      this.response = options.response
    }
    if (options?.data !== undefined) {
      this.data = options.data
    }
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Context passed to a custom {@link UploadTransport} function.
 */
export interface UploadTransportContext {
  /** The browser `File` being uploaded. */
  file: File
  /** Abort signal triggered if the upload is cancelled, removed, destroyed, or times out. */
  signal: AbortSignal
  /** Progress callback receiving bytes loaded and total bytes. */
  onProgress: (loaded: number, total: number) => void
  /** Target URL from `UploadDestination.url`. */
  url: string
  /** HTTP method (`'POST'`, `'PUT'`, `'PATCH'`). */
  method: string
  /** Optional HTTP headers from `UploadDestination.headers`. */
  headers?: Record<string, string>
  /** Whether to include credentials (cookies) with the upload request. */
  withCredentials?: boolean
}

/**
 * Custom upload transport function that sends a prepared multipart `FormData` body.
 *
 * @param formData - Multipart form payload containing the file and any `additionalData`.
 * @param context - Upload metadata, abort signal, and progress reporter.
 * @returns Promise resolving to the parsed server response.
 */
export type UploadTransport = (
  formData: FormData,
  context: UploadTransportContext,
) => Promise<unknown>

/**
 * Minimal structural contract of a bonded HTTP client (matching `@molecule/app-http`'s
 * `HttpClient`) so upload providers can route through the app's bonded HTTP client
 * without adding a hard dependency on `@molecule/app-http`.
 */
export interface BondedHttpClientLike {
  /** Generic HTTP request method accepting a config with `method`, `url`, and `data`. */
  request?: (config: {
    method: 'POST' | 'PUT' | 'PATCH'
    url: string
    data?: unknown
    headers?: Record<string, string>
    withCredentials?: boolean
    signal?: AbortSignal
    timeout?: number
  }) => Promise<unknown>
  /** POST request shorthand accepting `(url, data, config)`. */
  post?: (
    url: string,
    data?: unknown,
    config?: {
      headers?: Record<string, string>
      withCredentials?: boolean
      signal?: AbortSignal
      timeout?: number
    },
  ) => Promise<unknown>
  /** PUT request shorthand accepting `(url, data, config)`. */
  put?: (
    url: string,
    data?: unknown,
    config?: {
      headers?: Record<string, string>
      withCredentials?: boolean
      signal?: AbortSignal
      timeout?: number
    },
  ) => Promise<unknown>
  /** PATCH request shorthand accepting `(url, data, config)`. */
  patch?: (
    url: string,
    data?: unknown,
    config?: {
      headers?: Record<string, string>
      withCredentials?: boolean
      signal?: AbortSignal
      timeout?: number
    },
  ) => Promise<unknown>
}

// ---------------------------------------------------------------------------
// File Validation
// ---------------------------------------------------------------------------

/**
 * Validation constraints applied to files before uploading.
 */
export interface FileValidation<TResult = string> {
  /** Maximum file size in bytes. */
  maxSize?: number
  /** Minimum file size in bytes. */
  minSize?: number
  /** Accepted MIME types (e.g. `['image/png', 'image/jpeg']`). */
  acceptedTypes?: string[]
  /** Accepted file extensions including the dot (e.g. `['.png', '.jpg']`). */
  acceptedExtensions?: string[]
  /** Maximum number of files allowed when multi-file is enabled. */
  maxFiles?: number
  /**
   * Custom validation function. Return `null` for valid, or an error
   * message string for invalid.
   *
   * @param file - The file to validate.
   * @returns `null` if valid, or an error message string.
   */
  custom?: (file: UploadFile<TResult>) => string | null
}

// ---------------------------------------------------------------------------
// Upload File
// ---------------------------------------------------------------------------

/**
 * Represents a file in the upload queue, including metadata and progress.
 */
export interface UploadFile<TResult = string> {
  /** Unique identifier for this file within the upload instance. */
  id: string
  /** Original file name. */
  name: string
  /** File size in bytes. */
  size: number
  /** MIME type of the file. */
  type: string
  /** Current upload status. */
  status: FileUploadStatus
  /** Upload progress as a percentage (0–100). */
  progress: number
  /** Error message if `status` is `'error'`. */
  error?: string
  /** Result value (URL, identifier, or parsed response object) after completion. */
  result?: TResult
  /** The original browser `File` passed to the uploader. */
  source?: File
  /** The portable file passed to the uploader. */
  pickedFile?: PickedFile
  /** Optional thumbnail/preview data URL for image files. */
  preview?: string
}

// ---------------------------------------------------------------------------
// Upload Destination
// ---------------------------------------------------------------------------

/**
 * Configuration for where and how files are uploaded.
 */
export interface UploadDestination<TResult = string> {
  /** Target URL for the upload request. */
  url: string
  /** HTTP method to use. Defaults to `'POST'`. */
  method?: 'POST' | 'PUT' | 'PATCH'
  /** Additional HTTP headers to include with the upload request. */
  headers?: Record<string, string>
  /** Whether to include credentials (cookies) with the upload request. */
  withCredentials?: boolean
  /** Form field name for the file data. Defaults to `'file'`. */
  fieldName?: string
  /** Additional form data to include with the upload request. */
  additionalData?: Record<string, string>
  /**
   * Custom upload transport function. When provided, overrides both the bonded
   * HTTP client and the built-in XHR/fetch transport.
   */
  transport?: UploadTransport
  /**
   * Whether to route uploads through a bonded HTTP client (`@molecule/app-http`)
   * when one is registered and no custom `transport` is given. Defaults to `true`.
   * Set to `false` to bypass the bonded HTTP client and use direct XHR/fetch
   * (for example, when byte-level XHR upload progress events are required).
   */
  useBondedHttp?: boolean
  /**
   * Custom function to extract or transform the result from the upload
   * response. Called after a successful upload. Non-string return values are
   * stored directly on `UploadFile.result` without `JSON.stringify`.
   *
   * @param response - The raw parsed response body.
   * @returns The typed upload result.
   */
  parseResponse?: (response: unknown) => TResult
}

// ---------------------------------------------------------------------------
// Event Handlers
// ---------------------------------------------------------------------------

/**
 * Event callbacks for the file upload lifecycle.
 */
export interface FileUploadEvents<TResult = string> {
  /** Called when files are added to the upload queue. */
  onFilesAdded?: (files: UploadFile<TResult>[]) => void
  /** Called when a file is removed from the queue. */
  onFileRemoved?: (file: UploadFile<TResult>) => void
  /** Called when a file's upload progress changes. */
  onProgress?: (file: UploadFile<TResult>, progress: number) => void
  /** Called when a file upload completes successfully. */
  onComplete?: (file: UploadFile<TResult>) => void
  /**
   * Called when a file upload fails.
   *
   * @param file - The failed upload file record.
   * @param error - Human-readable error message.
   * @param cause - Optional underlying `Error` (e.g. {@link UploadHttpError} on non-2xx responses).
   */
  onError?: (file: UploadFile<TResult>, error: string, cause?: Error) => void
  /** Called when all files in the queue have been processed. */
  onAllComplete?: (files: UploadFile<TResult>[]) => void
  /** Called when a file fails validation. */
  onValidationError?: (file: UploadFile<TResult>, errors: string[]) => void
  /**
   * Called when a file is cancelled or removed while its upload is in flight.
   */
  onDiscard?: (file: UploadFile<TResult>) => void
  /**
   * Called when an underlying transport promise resolves AFTER the file was
   * cancelled or removed (for example, the server had already saved the file),
   * giving the caller an opportunity to delete the orphaned server artifact.
   */
  onLateSuccess?: (file: UploadFile<TResult>, response: unknown) => void
}

// ---------------------------------------------------------------------------
// Upload Options
// ---------------------------------------------------------------------------

/**
 * Configuration for creating a file upload instance.
 */
export interface FileUploadOptions<TResult = string> {
  /** Upload destination configuration. */
  destination: UploadDestination<TResult>
  /** File validation constraints. */
  validation?: FileValidation<TResult>
  /** Whether to allow multiple file selection. Defaults to `true`. */
  multiple?: boolean
  /** Whether to start uploading immediately when files are added. Defaults to `false`. */
  autoUpload?: boolean
  /** Maximum number of concurrent uploads. Defaults to `3`. */
  maxConcurrent?: number
  /** Whether to generate image previews for image files. Defaults to `false`. */
  imagePreview?: boolean
  /** Maximum width/height in pixels for image previews. Defaults to `200`. */
  imagePreviewMaxSize?: number
  /** Event callbacks. */
  events?: FileUploadEvents<TResult>
}

// ---------------------------------------------------------------------------
// Upload Instance
// ---------------------------------------------------------------------------

/**
 * A live file upload instance exposing queue management and upload control.
 */
export interface FileUploadInstance<TResult = string> {
  // -- Queue management ---------------------------------------------------

  /**
   * Adds files to the upload queue.
   *
   * @param files - Browser files or portable selections to add, in queue order.
   * @returns The `UploadFile` representations that were added (after validation).
   */
  addFiles(files: readonly UploadSource[]): UploadFile<TResult>[]

  /**
   * Removes a file from the upload queue.
   *
   * @param fileId - The ID of the file to remove.
   */
  removeFile(fileId: string): void

  /** Removes all files from the upload queue. */
  clearFiles(): void

  /** Returns all files currently in the upload queue. */
  getFiles(): UploadFile<TResult>[]

  /**
   * Returns a single file by ID, or `undefined` if not found.
   *
   * @param fileId - The ID of the file to retrieve.
   * @returns The file, or `undefined`.
   */
  getFile(fileId: string): UploadFile<TResult> | undefined

  // -- Upload control -----------------------------------------------------

  /** Starts uploading all queued files that are in `'idle'` status. */
  upload(): void

  /**
   * Cancels the upload for a specific file.
   *
   * @param fileId - The ID of the file whose upload to cancel.
   */
  cancelUpload(fileId: string): void

  /** Cancels all active uploads. */
  cancelAll(): void

  /**
   * Retries a failed upload.
   *
   * @param fileId - The ID of the file to retry.
   */
  retry(fileId: string): void

  /** Retries all failed uploads. */
  retryAll(): void

  // -- State queries ------------------------------------------------------

  /** Returns `true` if any file is currently uploading. */
  isUploading(): boolean

  /**
   * Returns the overall upload progress as a percentage (0–100)
   * across all files.
   */
  getTotalProgress(): number

  // -- Lifecycle ----------------------------------------------------------

  /** Releases resources held by the upload instance. */
  destroy(): void
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Contract that bond packages must implement to provide file upload
 * functionality.
 */
export interface FileUploadProvider {
  /**
   * Creates a new file upload instance from the given options.
   *
   * @param options - Upload configuration including destination, validation, and events.
   * @returns A file upload instance for managing queued files and uploads.
   */
  createUploader<TResult = string>(options: FileUploadOptions<TResult>): FileUploadInstance<TResult>
}
