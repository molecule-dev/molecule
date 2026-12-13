/**
 * FilePond-style implementation of the molecule FileUploadProvider.
 *
 * Provides a headless file upload engine with validation, progress tracking,
 * concurrency control, and image preview generation following FilePond's
 * patterns and server protocol.
 *
 * @module
 */

import type {
  BondedHttpClientLike,
  FileUploadInstance,
  FileUploadOptions,
  FileUploadProvider,
  FileValidation,
  UploadDestination,
  UploadFile,
  UploadSource,
  UploadTransport,
} from '@molecule/app-file-upload'
import { getBondedHttpClient, UploadHttpError } from '@molecule/app-file-upload'
import { fromBrowserFile, type PickedFile } from '@molecule/app-filesystem'
import { t } from '@molecule/app-i18n'

import type { FilepondConfig } from './types.js'

// ---------------------------------------------------------------------------
// ID generation
// ---------------------------------------------------------------------------

let idCounter = 0

/**
 * Generates a unique file ID.
 *
 * @returns A unique string identifier.
 */
function generateId(): string {
  idCounter += 1
  return `fp-${Date.now()}-${idCounter}`
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validates a file against the provided validation rules.
 *
 * @param file - The upload file to validate.
 * @param validation - The validation constraints.
 * @param currentFileCount - Current number of files already in the queue.
 * @returns An array of error messages (empty if valid).
 */
function validateFile<TResult = string>(
  file: UploadFile<TResult>,
  validation: FileValidation<TResult> | undefined,
  currentFileCount: number,
): string[] {
  if (!validation) return []

  const errors: string[] = []

  if (validation.maxSize !== undefined && file.size > validation.maxSize) {
    errors.push(
      t(
        'fileUpload.error.maxSize',
        { maxSize: validation.maxSize },
        { defaultValue: 'File exceeds maximum size of {{maxSize}} bytes' },
      ),
    )
  }

  if (validation.minSize !== undefined && file.size < validation.minSize) {
    errors.push(
      t(
        'fileUpload.error.minSize',
        { minSize: validation.minSize },
        { defaultValue: 'File is below minimum size of {{minSize}} bytes' },
      ),
    )
  }

  if (validation.acceptedTypes?.length) {
    const accepted = validation.acceptedTypes.some((type) => {
      if (type.endsWith('/*')) {
        return file.type.startsWith(type.slice(0, -1))
      }
      return file.type === type
    })
    if (!accepted) {
      errors.push(
        t(
          'fileUpload.error.typeNotAccepted',
          { type: file.type },
          { defaultValue: 'File type "{{type}}" is not accepted' },
        ),
      )
    }
  }

  if (validation.acceptedExtensions?.length) {
    const dotIdx = file.name.lastIndexOf('.')
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : ''
    if (!validation.acceptedExtensions.includes(ext)) {
      errors.push(
        t(
          'fileUpload.error.extensionNotAccepted',
          { extension: ext },
          { defaultValue: 'File extension "{{extension}}" is not accepted' },
        ),
      )
    }
  }

  if (validation.maxFiles !== undefined && currentFileCount >= validation.maxFiles) {
    errors.push(
      t(
        'fileUpload.error.maxFiles',
        { maxFiles: validation.maxFiles },
        { defaultValue: 'Maximum number of files ({{maxFiles}}) reached' },
      ),
    )
  }

  if (validation.custom) {
    const customError = validation.custom(file)
    if (customError) {
      errors.push(customError)
    }
  }

  return errors
}

// ---------------------------------------------------------------------------
// Error payload parsing
// ---------------------------------------------------------------------------

/** Extracted fields from a non-2xx server error body. */
interface ParsedErrorPayload {
  message?: string
  errorKey?: string
  data?: unknown
}

/**
 * Parses a server error response body (JSON string or already-parsed value)
 * extracting `error`, `message`, and `errorKey` when present.
 *
 * @param raw - Raw response text or parsed object.
 * @returns Extracted message, errorKey, and parsed data.
 */
function parseErrorPayload(raw: unknown): ParsedErrorPayload {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    try {
      parsed = JSON.parse(trimmed)
    } catch (_error) {
      // Non-JSON response body (plain text or HTML); retain raw text as `data`.
      return { data: raw }
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as { error?: unknown; errorKey?: unknown; message?: unknown }
    const message =
      typeof record.error === 'string' && record.error.trim()
        ? record.error
        : typeof record.message === 'string' && record.message.trim()
          ? record.message
          : undefined
    const errorKey =
      typeof record.errorKey === 'string' && record.errorKey.trim() ? record.errorKey : undefined
    return { message, errorKey, data: parsed }
  }
  return { data: parsed }
}

/**
 * Builds an {@link UploadHttpError} for a non-2xx HTTP response, preferring the
 * server's `error` or `message` field and falling back to the translated status
 * message when none is present.
 *
 * @param status - HTTP status code.
 * @param rawBody - Raw response text or parsed body.
 * @param response - Optional raw response object.
 * @param fallbackErrorKey - Optional fallback errorKey if the body contains none.
 * @returns A structured `UploadHttpError`.
 */
function buildUploadHttpError(
  status: number,
  rawBody: unknown,
  response?: unknown,
  fallbackErrorKey?: string,
): UploadHttpError {
  const payload = parseErrorPayload(rawBody)
  const fallbackMessage = t(
    'fileUpload.error.uploadFailedStatus',
    { status },
    { defaultValue: 'Upload failed with status {{status}}' },
  )
  return new UploadHttpError(payload.message ?? fallbackMessage, status, {
    errorKey: payload.errorKey ?? fallbackErrorKey,
    response,
    data: payload.data,
  })
}

// ---------------------------------------------------------------------------
// Upload transport
// ---------------------------------------------------------------------------

/** Handle returned from an upload transport to allow cancellation. */
interface UploadHandle {
  /** Promise that resolves with the server response on success. */
  promise: Promise<unknown>
  /** Aborts the in-progress upload. */
  abort: () => void
}

/**
 * Resolves a browser `File` instance for a custom transport context.
 *
 * @param source - The portable file selection.
 * @param formData - The prepared multipart form data.
 * @param fieldName - Form field name containing the file.
 * @param browserFile - Original browser `File` when available.
 * @returns A `File` instance representing the upload payload.
 */
function resolveTransportFile(
  source: PickedFile,
  formData: FormData,
  fieldName: string,
  browserFile?: File,
): File {
  if (browserFile) return browserFile
  if (typeof formData.get === 'function') {
    const part = formData.get(fieldName)
    if (typeof File !== 'undefined' && part instanceof File) {
      return part
    }
  }
  return new File([], source.name, { type: source.type })
}

/**
 * Uploads a single file using a custom {@link UploadTransport}, a bonded HTTP
 * client (`@molecule/app-http`), XMLHttpRequest (browser with progress events),
 * or `fetch` (Node/SSR fallback).
 *
 * @param source - The file selection to upload.
 * @param destination - Upload destination configuration.
 * @param onProgress - Progress callback receiving loaded and total bytes.
 * @param timeout - Request timeout in milliseconds.
 * @param browserFile - Original browser `File` when available.
 * @returns An UploadHandle with promise and abort.
 */
function uploadTransport<TResult = string>(
  source: PickedFile,
  destination: UploadDestination<TResult>,
  onProgress: (loaded: number, total: number) => void,
  timeout: number,
  browserFile?: File,
): UploadHandle {
  const method = destination.method ?? 'POST'
  const fieldName = destination.fieldName ?? 'file'

  const formData = new FormData()
  try {
    source.appendTo(formData, fieldName)
  } catch (error) {
    return {
      promise: Promise.reject(error instanceof Error ? error : new Error(String(error))),
      abort: () => undefined,
    }
  }

  if (destination.additionalData) {
    for (const [key, value] of Object.entries(destination.additionalData)) {
      formData.append(key, value)
    }
  }

  // 1. Custom transport always takes precedence.
  if (destination.transport) {
    const file = resolveTransportFile(source, formData, fieldName, browserFile)
    return uploadWithCustomTransport(
      destination.transport,
      formData,
      file,
      destination,
      method,
      onProgress,
      timeout,
    )
  }

  // 2. Bonded HTTP client (@molecule/app-http) when registered and not opted out.
  if (destination.useBondedHttp !== false) {
    const bondedHttp = getBondedHttpClient()
    if (bondedHttp && supportsBondedHttpMethod(bondedHttp, method)) {
      return uploadWithBondedHttp(bondedHttp, formData, destination, method, timeout)
    }
  }

  // 3. XMLHttpRequest when available (browser) for byte-level progress events.
  if (typeof XMLHttpRequest !== 'undefined') {
    return uploadWithXHR(
      destination.url,
      method,
      formData,
      destination.headers,
      destination.withCredentials,
      onProgress,
      timeout,
    )
  }

  // 4. Fallback to fetch (Node/SSR) — no upload progress events.
  return uploadWithFetch(
    destination.url,
    method,
    formData,
    destination.headers,
    destination.withCredentials,
    timeout,
  )
}

/**
 * Checks whether a bonded HTTP client can send the requested upload method.
 *
 * @param client - Bonded HTTP client.
 * @param method - Upload HTTP method.
 * @returns `true` if the client exposes `request` or the verb method.
 */
function supportsBondedHttpMethod(
  client: BondedHttpClientLike,
  method: 'POST' | 'PUT' | 'PATCH',
): boolean {
  if (typeof client.request === 'function') return true
  if (method === 'POST') return typeof client.post === 'function'
  if (method === 'PUT') return typeof client.put === 'function'
  return typeof client.patch === 'function'
}

/**
 * Uploads using a user-supplied {@link UploadTransport} function.
 *
 * @param transport - Custom transport function.
 * @param formData - Prepared multipart form data.
 * @param file - The browser `File` being uploaded.
 * @param destination - Destination metadata.
 * @param method - Resolved HTTP method.
 * @param onProgress - Progress callback.
 * @param timeout - Timeout in milliseconds.
 * @returns An UploadHandle.
 */
function uploadWithCustomTransport<TResult>(
  transport: UploadTransport,
  formData: FormData,
  file: File,
  destination: UploadDestination<TResult>,
  method: 'POST' | 'PUT' | 'PATCH',
  onProgress: (loaded: number, total: number) => void,
  timeout: number,
): UploadHandle {
  const controller = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeoutError = (): Error =>
    new Error(t('fileUpload.error.timedOut', undefined, { defaultValue: 'Upload timed out' }))

  if (timeout > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true
      controller.abort(timeoutError())
    }, timeout)
  }

  let rawPromise: Promise<unknown>
  try {
    rawPromise = Promise.resolve(
      transport(formData, {
        file,
        signal: controller.signal,
        onProgress,
        url: destination.url,
        method,
        headers: destination.headers,
        withCredentials: destination.withCredentials,
      }),
    )
  } catch (error) {
    if (timeoutId) clearTimeout(timeoutId)
    rawPromise = Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }

  const promise = rawPromise
    .then((res) => {
      if (timeoutId) clearTimeout(timeoutId)
      return res
    })
    .catch((err: unknown) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (timedOut) {
        throw timeoutError()
      }
      throw err
    })

  return {
    promise,
    abort: () => {
      if (timeoutId) clearTimeout(timeoutId)
      controller.abort()
    },
  }
}

/**
 * Uploads through a bonded HTTP client (`@molecule/app-http`), unwrapping
 * `HttpResponse.data` and normalizing HTTP failures into {@link UploadHttpError}.
 *
 * @param client - Bonded HTTP client.
 * @param formData - Prepared multipart form data.
 * @param destination - Destination metadata.
 * @param method - Resolved HTTP method.
 * @param timeout - Request timeout in milliseconds.
 * @returns An UploadHandle.
 */
function uploadWithBondedHttp<TResult>(
  client: BondedHttpClientLike,
  formData: FormData,
  destination: UploadDestination<TResult>,
  method: 'POST' | 'PUT' | 'PATCH',
  timeout: number,
): UploadHandle {
  const controller = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeoutError = (): Error =>
    new Error(t('fileUpload.error.timedOut', undefined, { defaultValue: 'Upload timed out' }))

  if (timeout > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true
      controller.abort(timeoutError())
    }, timeout)
  }

  const requestConfig: {
    headers?: Record<string, string>
    withCredentials?: boolean
    signal: AbortSignal
    timeout?: number
  } = {
    signal: controller.signal,
    ...(destination.headers !== undefined ? { headers: destination.headers } : {}),
    ...(destination.withCredentials !== undefined
      ? { withCredentials: destination.withCredentials }
      : {}),
    ...(timeout > 0 ? { timeout } : {}),
  }

  let rawPromise: Promise<unknown>
  try {
    if (typeof client.request === 'function') {
      rawPromise = client.request({
        method,
        url: destination.url,
        data: formData,
        ...requestConfig,
      })
    } else if (method === 'POST' && typeof client.post === 'function') {
      rawPromise = client.post(destination.url, formData, requestConfig)
    } else if (method === 'PUT' && typeof client.put === 'function') {
      rawPromise = client.put(destination.url, formData, requestConfig)
    } else if (method === 'PATCH' && typeof client.patch === 'function') {
      rawPromise = client.patch(destination.url, formData, requestConfig)
    } else {
      rawPromise = Promise.reject(new Error(`Bonded HTTP client does not support ${method}`))
    }
  } catch (error) {
    if (timeoutId) clearTimeout(timeoutId)
    rawPromise = Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }

  const promise = rawPromise
    .then((res) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (res && typeof res === 'object' && 'data' in res) {
        return (res as { data: unknown }).data
      }
      return res
    })
    .catch((err: unknown) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (timedOut) {
        throw timeoutError()
      }
      if (err instanceof UploadHttpError) {
        throw err
      }
      if (err && typeof err === 'object') {
        const httpLike = err as {
          status?: unknown
          errorKey?: unknown
          response?: { data?: unknown }
        }
        if (typeof httpLike.status === 'number' && httpLike.status >= 100) {
          throw buildUploadHttpError(
            httpLike.status,
            httpLike.response?.data,
            httpLike.response,
            typeof httpLike.errorKey === 'string' ? httpLike.errorKey : undefined,
          )
        }
      }
      throw err
    })

  return {
    promise,
    abort: () => {
      if (timeoutId) clearTimeout(timeoutId)
      controller.abort()
    },
  }
}

/**
 * Uploads using XMLHttpRequest with upload progress events.
 *
 * @param url - Target URL.
 * @param method - HTTP method.
 * @param body - Form data body.
 * @param headers - Optional headers.
 * @param withCredentials - Optional credentials flag.
 * @param onProgress - Progress callback.
 * @param timeout - Request timeout.
 * @returns An UploadHandle.
 */
function uploadWithXHR(
  url: string,
  method: string,
  body: FormData,
  headers: Record<string, string> | undefined,
  withCredentials: boolean | undefined,
  onProgress: (loaded: number, total: number) => void,
  timeout: number,
): UploadHandle {
  const xhr = new XMLHttpRequest()

  const promise = new Promise<unknown>((resolve, reject) => {
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        onProgress(e.loaded, e.total)
      }
    })

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText))
        } catch (_error) {
          // Response is not valid JSON — treat it as a plain-text string, which is safe.
          resolve(xhr.responseText)
        }
      } else {
        let rawBody: unknown
        try {
          rawBody = xhr.responseText
        } catch (_error) {
          // Non-text responseType; fall back to xhr.response.
          rawBody = xhr.response
        }
        reject(buildUploadHttpError(xhr.status, rawBody, xhr))
      }
    })

    xhr.addEventListener('error', () => {
      reject(
        new Error(
          t('fileUpload.error.networkError', undefined, {
            defaultValue: 'Upload failed due to a network error',
          }),
        ),
      )
    })

    xhr.addEventListener('abort', () => {
      reject(
        new Error(t('fileUpload.error.cancelled', undefined, { defaultValue: 'Upload cancelled' })),
      )
    })

    xhr.addEventListener('timeout', () => {
      reject(
        new Error(t('fileUpload.error.timedOut', undefined, { defaultValue: 'Upload timed out' })),
      )
    })

    xhr.open(method, url)
    xhr.timeout = timeout
    if (withCredentials !== undefined) {
      xhr.withCredentials = withCredentials
    }

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        xhr.setRequestHeader(key, value)
      }
    }

    xhr.send(body)
  })

  return { promise, abort: () => xhr.abort() }
}

/**
 * Uploads using fetch (no upload progress events).
 *
 * @param url - Target URL.
 * @param method - HTTP method.
 * @param body - Form data body.
 * @param headers - Optional headers.
 * @param withCredentials - Optional credentials flag.
 * @param timeout - Request timeout.
 * @returns An UploadHandle.
 */
function uploadWithFetch(
  url: string,
  method: string,
  body: FormData,
  headers: Record<string, string> | undefined,
  withCredentials: boolean | undefined,
  timeout: number,
): UploadHandle {
  const controller = new AbortController()

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  if (timeout > 0) {
    // Abort with an explicit reason so a timeout rejects with 'Upload timed out'
    // (parity with the XHR path) instead of a generic AbortError — otherwise a
    // caller cannot tell a timeout apart from a cancellation or network abort.
    timeoutId = setTimeout(
      () =>
        controller.abort(
          new Error(
            t('fileUpload.error.timedOut', undefined, { defaultValue: 'Upload timed out' }),
          ),
        ),
      timeout,
    )
  }

  const fetchInit: RequestInit = {
    method,
    body,
    headers,
    signal: controller.signal,
    ...(withCredentials !== undefined
      ? { credentials: withCredentials ? 'include' : 'same-origin' }
      : {}),
  }

  const promise = fetch(url, fetchInit)
    .then(async (res) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (!res.ok) {
        const errorText =
          typeof res.text === 'function' ? await res.text().catch((_err: unknown) => '') : ''
        throw buildUploadHttpError(res.status, errorText, res)
      }
      const text = await res.text()
      try {
        return JSON.parse(text)
      } catch (_error) {
        // Response is not valid JSON — treat it as a plain-text string, which is safe.
        return text
      }
    })
    .catch((err: unknown) => {
      if (timeoutId) clearTimeout(timeoutId)
      throw err
    })

  return {
    promise,
    abort: () => {
      if (timeoutId) clearTimeout(timeoutId)
      controller.abort()
    },
  }
}

// ---------------------------------------------------------------------------
// Image preview
// ---------------------------------------------------------------------------

/**
 * Generates a data URL preview for an image file.
 *
 * @param source - The original file selection.
 * @param maxSize - Maximum width/height in pixels.
 * @returns A promise resolving to the data URL string, or undefined.
 */
async function generatePreview(source: PickedFile, maxSize: number): Promise<string | undefined> {
  if (typeof FileReader === 'undefined') return undefined
  const formData = new FormData()
  if (typeof formData.get !== 'function') return undefined
  source.appendTo(formData, 'file')
  const file = formData.get('file')
  if (file === null || typeof file === 'string') return undefined

  return new Promise<string | undefined>((resolve) => {
    const reader = new FileReader()

    reader.onload = () => {
      const dataUrl = reader.result
      if (typeof dataUrl !== 'string') {
        resolve(undefined)
        return
      }

      // Return the original preview where canvas resizing is unavailable.
      if (
        typeof document === 'undefined' ||
        typeof HTMLCanvasElement === 'undefined' ||
        typeof Image !== 'function'
      ) {
        resolve(dataUrl)
        return
      }

      // Resize using canvas in browser environments
      const browserDocument = document
      const img = new Image()
      img.onload = () => {
        let { width, height } = img
        if (width > maxSize || height > maxSize) {
          const ratio = Math.min(maxSize / width, maxSize / height)
          width = Math.round(width * ratio)
          height = Math.round(height * ratio)
        }
        const canvas = browserDocument.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height)
          resolve(canvas.toDataURL(file.type))
        } else {
          resolve(dataUrl)
        }
      }
      img.onerror = () => resolve(undefined)
      img.src = dataUrl
    }

    reader.onerror = () => resolve(undefined)
    reader.readAsDataURL(file)
  })
}

// ---------------------------------------------------------------------------
// Upload instance
// ---------------------------------------------------------------------------

/** Active upload bookkeeping entry for per-attempt discard tracking. */
interface ActiveUploadEntry {
  /** Transport handle for aborting the in-flight request. */
  handle: UploadHandle
  /** Marked `true` once this upload attempt has been cancelled, removed, cleared, or destroyed. */
  discarded: boolean
}

/**
 * Creates a FileUploadInstance backed by FilePond-style processing.
 *
 * @param options - Upload configuration including destination, validation, and events.
 * @param config - Optional FilePond-specific settings.
 * @returns A FileUploadInstance for managing queued files and uploads.
 */
function createUploaderInstance<TResult = string>(
  options: FileUploadOptions<TResult>,
  config: FilepondConfig = {},
): FileUploadInstance<TResult> {
  const files: UploadFile<TResult>[] = []
  const activeUploads = new Map<string, ActiveUploadEntry>()
  const events = options.events ?? {}
  const maxConcurrent = options.maxConcurrent ?? 3
  const allowMultiple = options.multiple ?? true
  const timeout = config.timeout ?? 0
  let destroyed = false

  /**
   * Processes the upload queue, starting uploads up to the concurrency limit.
   */
  function processQueue(): void {
    if (destroyed) return
    const activeCount = activeUploads.size
    const idleFiles = files.filter((f) => f.status === 'idle')
    const slotsAvailable = maxConcurrent - activeCount

    for (let i = 0; i < Math.min(slotsAvailable, idleFiles.length); i++) {
      startUpload(idleFiles[i])
    }
  }

  /**
   * Starts uploading a single file.
   *
   * @param file - The UploadFile record to upload.
   */
  function startUpload(file: UploadFile<TResult>): void {
    const source = file.pickedFile ?? (file.source && fromBrowserFile(file.source))
    if (!source) {
      const noSourceMsg = t('fileUpload.error.noSource', undefined, {
        defaultValue: 'No source file available',
      })
      Object.assign(file, { status: 'error' as const, error: noSourceMsg })
      events.onError?.(file, noSourceMsg)
      checkAllComplete()
      return
    }

    Object.assign(file, { status: 'uploading' as const, progress: 0 })

    const entry: ActiveUploadEntry = {
      handle: { promise: Promise.resolve(), abort: () => undefined },
      discarded: false,
    }

    const handle = uploadTransport(
      source,
      options.destination,
      (loaded, total) => {
        if (entry.discarded || destroyed) return
        const progress = total > 0 ? Math.round((loaded / total) * 100) : 0
        file.progress = progress
        events.onProgress?.(file, progress)
      },
      timeout,
      file.source,
    )
    entry.handle = handle
    activeUploads.set(file.id, entry)

    handle.promise
      .then((response) => {
        if (activeUploads.get(file.id) === entry) {
          activeUploads.delete(file.id)
        }
        if (entry.discarded) {
          events.onLateSuccess?.(file, response)
          if (!destroyed) {
            processQueue()
            checkAllComplete()
          }
          return
        }
        const result: TResult = options.destination.parseResponse
          ? options.destination.parseResponse(response)
          : ((typeof response === 'string' ? response : JSON.stringify(response)) as TResult)
        Object.assign(file, { status: 'complete' as const, progress: 100, result })
        events.onComplete?.(file)
        processQueue()
        checkAllComplete()
      })
      .catch((err: unknown) => {
        if (activeUploads.get(file.id) === entry) {
          activeUploads.delete(file.id)
        }
        if (entry.discarded || file.status === 'cancelled') {
          if (!destroyed) {
            processQueue()
            checkAllComplete()
          }
          return
        }
        const errorObj = err instanceof Error ? err : new Error(String(err))
        const errorMsg =
          errorObj.message ||
          t('fileUpload.error.uploadFailed', undefined, { defaultValue: 'Upload failed' })
        Object.assign(file, { status: 'error' as const, error: errorMsg })
        events.onError?.(file, errorMsg, errorObj)
        processQueue()
        checkAllComplete()
      })
  }

  /**
   * Checks if all files have been processed and fires onAllComplete if so.
   */
  function checkAllComplete(): void {
    // Every non-terminal FileUploadStatus counts as pending, including 'processing'
    // (this implementation never sets it — startUpload() only moves a file through
    // 'idle' -> 'uploading' -> 'complete'/'error'/'cancelled' — but a future
    // contributor using the core FileUploadStatus enum must not get an early
    // onAllComplete for a file the core contract still calls in-flight).
    const pending = files.some(
      (f) =>
        f.status === 'idle' ||
        f.status === 'uploading' ||
        f.status === 'preparing' ||
        f.status === 'processing',
    )
    if (!pending && files.length > 0) {
      events.onAllComplete?.([...files])
    }
  }

  // -------------------------------------------------------------------------
  // Instance
  // -------------------------------------------------------------------------

  const instance: FileUploadInstance<TResult> = {
    addFiles(incoming: readonly UploadSource[]): UploadFile<TResult>[] {
      const toProcess = allowMultiple ? incoming : incoming.slice(0, 1)
      const added: UploadFile<TResult>[] = []

      for (const source of toProcess) {
        const uploadFile: UploadFile<TResult> = {
          id: generateId(),
          name: source.name,
          size: source.size,
          type: source.type,
          status: 'idle',
          progress: 0,
          ...('appendTo' in source ? { pickedFile: source } : { source }),
        }

        const errors = validateFile(uploadFile, options.validation, files.length)
        if (errors.length > 0) {
          events.onValidationError?.(uploadFile, errors)
          continue
        }

        files.push(uploadFile)
        added.push(uploadFile)

        // Generate preview asynchronously if enabled
        if (options.imagePreview && source.type.startsWith('image/')) {
          const maxSize = options.imagePreviewMaxSize ?? 200
          const selection = 'appendTo' in source ? source : fromBrowserFile(source)
          void generatePreview(selection, maxSize)
            .then((preview) => {
              if (preview) uploadFile.preview = preview
            })
            .catch((_error: unknown) => {
              // A preview is optional. The upload still reports any source error through onError.
            })
        }
      }

      if (added.length > 0) {
        events.onFilesAdded?.(added)

        if (options.autoUpload) {
          processQueue()
        }
      }

      return added
    },

    removeFile(fileId: string): void {
      const idx = files.findIndex((f) => f.id === fileId)
      if (idx === -1) return

      const file = files[idx]

      // Cancel if actively uploading. Mark 'cancelled' and discarded BEFORE aborting
      // so the transport rejection is recognized as intentional and any late resolution
      // routes to `onLateSuccess` rather than `onComplete`.
      const entry = activeUploads.get(fileId)
      if (entry) {
        entry.discarded = true
        file.status = 'cancelled'
        activeUploads.delete(fileId)
        entry.handle.abort()
      }

      files.splice(idx, 1)
      if (entry) {
        events.onDiscard?.(file)
      }
      events.onFileRemoved?.(file)
    },

    clearFiles(): void {
      const discardedFiles: UploadFile<TResult>[] = []
      for (const [id, entry] of activeUploads) {
        // Mark 'cancelled' and discarded before aborting (see removeFile) so cleared
        // files don't surface onError from their aborted transports.
        entry.discarded = true
        const file = files.find((f) => f.id === id)
        if (file) {
          file.status = 'cancelled'
          discardedFiles.push(file)
        }
        activeUploads.delete(id)
        entry.handle.abort()
      }
      files.length = 0
      for (const file of discardedFiles) {
        events.onDiscard?.(file)
      }
    },

    getFiles(): UploadFile<TResult>[] {
      return [...files]
    },

    getFile(fileId: string): UploadFile<TResult> | undefined {
      return files.find((f) => f.id === fileId)
    },

    upload(): void {
      processQueue()
    },

    cancelUpload(fileId: string): void {
      const file = files.find((f) => f.id === fileId)
      if (!file || file.status !== 'uploading') return

      const entry = activeUploads.get(fileId)
      file.status = 'cancelled'
      if (entry) {
        entry.discarded = true
        activeUploads.delete(fileId)
        entry.handle.abort()
        events.onDiscard?.(file)
      }
    },

    cancelAll(): void {
      for (const file of files) {
        if (file.status === 'uploading') {
          const entry = activeUploads.get(file.id)
          file.status = 'cancelled'
          if (entry) {
            entry.discarded = true
            activeUploads.delete(file.id)
            entry.handle.abort()
            events.onDiscard?.(file)
          }
        }
      }
    },

    retry(fileId: string): void {
      const file = files.find((f) => f.id === fileId)
      if (!file || (file.status !== 'error' && file.status !== 'cancelled')) return

      Object.assign(file, { status: 'idle' as const, progress: 0, error: undefined })

      if (options.autoUpload) {
        processQueue()
      }
    },

    retryAll(): void {
      for (const file of files) {
        if (file.status === 'error' || file.status === 'cancelled') {
          Object.assign(file, { status: 'idle' as const, progress: 0, error: undefined })
        }
      }

      if (options.autoUpload) {
        processQueue()
      }
    },

    isUploading(): boolean {
      return files.some((f) => f.status === 'uploading')
    },

    getTotalProgress(): number {
      if (files.length === 0) return 0
      const total = files.reduce((sum, f) => sum + f.progress, 0)
      return Math.round(total / files.length)
    },

    destroy(): void {
      destroyed = true
      const discardedFiles: UploadFile<TResult>[] = []
      for (const [id, entry] of activeUploads) {
        // Mark 'cancelled' and discarded before aborting (see removeFile) so no
        // onError fires after the instance has been destroyed.
        entry.discarded = true
        const file = files.find((f) => f.id === id)
        if (file) {
          file.status = 'cancelled'
          discardedFiles.push(file)
        }
        entry.handle.abort()
      }
      activeUploads.clear()
      files.length = 0
      for (const file of discardedFiles) {
        events.onDiscard?.(file)
      }
    },
  }

  return instance
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Creates a FilePond-style file upload provider.
 *
 * @param config - Optional FilePond-specific configuration.
 * @returns A `FileUploadProvider` backed by FilePond-style processing.
 *
 * @example
 * ```typescript
 * import { createFilepondProvider } from '@molecule/app-file-upload-filepond'
 * import { setProvider } from '@molecule/app-file-upload'
 *
 * setProvider(createFilepondProvider())
 * ```
 */
export function createFilepondProvider(config: FilepondConfig = {}): FileUploadProvider {
  return {
    createUploader<TResult = string>(
      options: FileUploadOptions<TResult>,
    ): FileUploadInstance<TResult> {
      return createUploaderInstance(options, config)
    },
  }
}

/** Default FilePond file upload provider instance. */
export const provider: FileUploadProvider = createFilepondProvider()
