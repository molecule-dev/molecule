/**
 * Google Cloud Storage upload provider implementation.
 *
 * Talks to the Cloud Storage JSON API through the global `fetch`, authenticated with a service
 * account JWT exchanged for an OAuth2 token (`node:crypto`, no Google SDK). `createProvider()`
 * builds an independent provider per store; the exported `provider` (and the module-level
 * `upload`/`abortUpload`/`deleteFile`/`getFile`) is the default, env-configured instance.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'
import type { FileInfo, UploadProvider } from '@molecule/api-uploads'
import { blockedTypeRefusal, UploadAbortedError, UploadRefusedError } from '@molecule/api-uploads'

import { createAccessTokenSource, resolveCredentials, rsaSha256Sign } from './auth.js'
import { registerLifecycleIntegration } from './lifecycle.js'
import {
  createV4SignedUrl,
  encodeObjectPath,
  GCS_SIGNED_URL_DEFAULT_EXPIRES_SECONDS,
  GCS_SIGNED_URL_MAX_EXPIRES_SECONDS,
} from './signing.js'
import {
  apiError,
  fetchText,
  GCS_DEFAULT_REQUEST_TIMEOUT_MS,
  GcsApiError,
  isRecord,
  parseJson,
  reportFailure,
  resolveBaseUrl,
  withDeadline,
} from './transport.js'
import type {
  File,
  GcsFileHead,
  GcsListedFile,
  GcsListOptions,
  GcsListResult,
  GcsSignedUrlOptions,
  GcsUploadsConfig,
} from './types.js'

const logger = getLogger()

/** Cloud Storage's object name limit, in UTF-8 bytes. */
const MAX_NAME_BYTES = 1024
const FILE_ID_SUFFIX_LENGTH = 36
const FILE_ID_SUFFIX_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** The longest `Content-Disposition` file name a signed URL carries, as `sendUpload()` does. */
const MAX_FILENAME_CHARS = 200

/** What `configNotConfiguredError` names as the disabled capability. */
const CAPABILITY = 'Google Cloud Storage uploads'

/** The metadata fields read back for `headFile()` and `listFiles()`. */
const HEAD_FIELDS = 'name,size,etag,generation,contentType,updated'

/**
 * Request options for a streamed body. Node's `fetch` refuses a `ReadableStream` body without
 * `duplex: 'half'`; lib.dom's `RequestInit` predates the field.
 */
interface StreamingRequestInit extends RequestInit {
  /** Send the body while the response may already be arriving (the only mode Node supports). */
  duplex: 'half'
}

/**
 * A Google Cloud Storage upload provider bound to one bucket. Implements `UploadProvider` and
 * also exposes its bucket, a metadata lookup, a listing and read-only V4 signed URLs.
 */
export interface GcsUploadProvider extends UploadProvider {
  /** The bucket this provider reads and writes. */
  readonly bucket: string
  /**
   * Streams a file into this store under a newly minted name (prefixed with `keyPrefix` when
   * set), with `Content-Disposition: attachment`.
   * @param fieldname - The form field name this file was submitted under.
   * @param stream - The readable stream of the file data.
   * @param info - File metadata (filename, encoding, mimeType).
   * @param onError - Called if the upload fails, is refused, or the stream exceeds its size limit.
   * @returns The file record; its `id` is the full object name.
   */
  upload(
    fieldname: string,
    stream: NodeJS.ReadableStream,
    info: FileInfo,
    onError: (error: Error) => void,
  ): File
  /**
   * Cancels an in-progress upload and waits for it to settle. The file's `uploadPromise`
   * rejects with `UploadAbortedError`, `onError` is not called, and an object that finished
   * writing while the abort was on its way is deleted.
   * @param file - The file record returned by `upload()`.
   */
  abortUpload(file: File): Promise<void>
  /**
   * Downloads a file.
   * @param id - The file id returned by `upload()`.
   * @returns A readable stream, or `null` if the id is invalid or the file does not exist.
   */
  getFile(id: string): Promise<NodeJS.ReadableStream | null>
  /**
   * Looks up an object's size, ETag, generation, type and modification time without
   * downloading it.
   * @param id - The file id returned by `upload()` (includes any `keyPrefix`).
   * @returns The object's metadata, or `null` if the id is invalid or the file does not exist.
   */
  headFile(id: string): Promise<GcsFileHead | null>
  /**
   * Lists one page of the files this provider wrote (under its `keyPrefix`).
   * @param options - Page size and the previous page's token.
   * @returns The page's files and the next page's token.
   */
  listFiles(options?: GcsListOptions): Promise<GcsListResult>
  /**
   * Builds a short-lived V4 signed URL that downloads one file without credentials. The URL
   * always downloads (attachment) and never grants a write. Needs a private key (a service
   * account key), not just a token.
   * @param id - The file id returned by `upload()`.
   * @param options - Expiry (default 900 s, at most 604800 s) and the download's file name.
   * @returns The URL, or `null` if the id is not one this provider mints.
   */
  getSignedUrl(id: string, options?: GcsSignedUrlOptions): Promise<string | null>
}

/**
 * Builds the store configuration the default `provider` uses, from the environment.
 *
 * Reads `GCS_BUCKET`, `GCS_BASE_URL` (default `https://storage.googleapis.com`) and
 * `GCS_PROJECT_ID` (sent as `userProject`, for a Requester Pays bucket). Credentials are left
 * unset: they are read from `GCS_SERVICE_ACCOUNT_JSON` (or `GCS_CLIENT_EMAIL` +
 * `GCS_PRIVATE_KEY`) at each request.
 *
 * @returns A snapshot of the env-driven configuration.
 */
export function configFromEnv(): GcsUploadsConfig {
  const userProject = process.env.GCS_PROJECT_ID
  return {
    bucket: process.env.GCS_BUCKET || '',
    baseUrl: resolveBaseUrl(),
    ...(userProject ? { userProject } : {}),
    requestTimeoutMs: GCS_DEFAULT_REQUEST_TIMEOUT_MS,
  }
}

/**
 * The error for an operation attempted with no bucket configured.
 * @param envDriven - Whether the configuration came from the environment.
 * @returns The error.
 */
function missingBucketError(envDriven: boolean): Error {
  return envDriven
    ? configNotConfiguredError('GCS_BUCKET', CAPABILITY)
    : new Error(
        'Google Cloud Storage bucket is not set — pass `bucket` to createProvider() (@molecule/api-uploads-gcs).',
      )
}

/**
 * The name a signed URL's download is saved under, as `Content-Disposition` (RFC 6266): at most
 * 200 characters, an ASCII fallback, and the UTF-8 name with lone surrogates replaced.
 * @param filename - The stored name.
 * @returns The header value.
 */
function attachmentDisposition(filename: string): string {
  const chars = Array.from(filename.slice(0, MAX_FILENAME_CHARS), (char) => {
    const code = char.codePointAt(0) ?? 0
    // A lone UTF-16 surrogate cannot be percent-encoded.
    return code >= 0xd800 && code <= 0xdfff ? String.fromCodePoint(0xfffd) : char
  })
  const ascii = chars
    .map((char) => {
      const code = char.codePointAt(0) ?? 0
      return code < 0x20 || code > 0x7e || char === '"' || char === '\\' || char === '%'
        ? '_'
        : char
    })
    .join('')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(chars.join(''))}`
}

/**
 * The content type an object is stored with: the declared one when it is a plain printable
 * header value, else `application/octet-stream` (never a CR/LF into the multipart body).
 * @param mimetype - The declared type, already cut to 255 characters.
 * @returns The type to store.
 */
const storedContentType = (mimetype: string): string =>
  /^[!-~][ -~]*$/.test(mimetype) ? mimetype : 'application/octet-stream'

/**
 * Reads one object resource of the JSON API into a {@link GcsFileHead}.
 * @param item - The parsed object resource.
 * @returns The metadata.
 */
function toFileHead(item: Record<string, unknown>): GcsFileHead {
  const size = Number(item.size)
  const updated = typeof item.updated === 'string' ? new Date(item.updated) : undefined
  return {
    bytes: Number.isFinite(size) ? size : 0,
    ...(typeof item.etag === 'string' ? { etag: item.etag } : {}),
    ...(typeof item.generation === 'string' ? { generation: item.generation } : {}),
    ...(typeof item.contentType === 'string' ? { contentType: item.contentType } : {}),
    ...(updated && !Number.isNaN(updated.getTime()) ? { lastModified: updated } : {}),
  }
}

/**
 * Builds a provider over a configuration whose `bucket` is read at every operation (so the
 * env-driven default keeps reading the env per call).
 * @param config - The store configuration (may expose fields as getters).
 * @param envDriven - Whether the configuration came from the environment (selects the missing-bucket error).
 * @returns The provider.
 */
function buildProvider(config: GcsUploadsConfig, envDriven: boolean): GcsUploadProvider {
  const tokens = createAccessTokenSource()
  const keyPrefix = config.keyPrefix ?? ''

  /**
   * Checks that an object name has this store's prefix and the suffix minted by `upload()`.
   * @param id - The object name supplied by the caller.
   * @returns Whether the name can address a file stored by this provider.
   */
  const isFileId = (id: string): boolean => {
    if (typeof id !== 'string' || !id.startsWith(keyPrefix)) return false
    const suffix = id.slice(keyPrefix.length)
    return (
      suffix.length === FILE_ID_SUFFIX_LENGTH &&
      FILE_ID_SUFFIX_PATTERN.test(suffix) &&
      Buffer.byteLength(id, 'utf8') <= MAX_NAME_BYTES
    )
  }

  const timeoutMs = (): number => {
    const ms = config.requestTimeoutMs
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
      ? ms
      : GCS_DEFAULT_REQUEST_TIMEOUT_MS
  }

  const requireBucket = (): string => {
    const bucket = config.bucket
    if (!bucket) throw missingBucketError(envDriven)
    return bucket
  }

  /**
   * Builds a request URL on the store's base URL, with `userProject` when one is configured.
   * @param path - The path under the base URL.
   * @param params - Query parameters; `undefined` values are left out.
   * @returns The URL.
   */
  const urlFor = (path: string, params: Record<string, string | undefined> = {}): string => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, value)
    }
    if (config.userProject) search.set('userProject', config.userProject)
    const query = search.toString()
    return `${resolveBaseUrl(config.baseUrl)}${path}${query ? `?${query}` : ''}`
  }

  const bucketPath = (bucket: string): string => `/storage/v1/b/${encodeURIComponent(bucket)}`
  const objectPath = (bucket: string, id: string): string =>
    `${bucketPath(bucket)}/o/${encodeURIComponent(id)}`

  /**
   * Resolves the credentials and a bearer token for one request.
   * @returns The `authorization` header value.
   */
  const authorization = async (): Promise<string> => {
    const creds = resolveCredentials(config.credentials, config.serviceAccountJson)
    return `Bearer ${await tokens.get(creds, timeoutMs())}`
  }

  /**
   * Sends one authenticated JSON API request and reads its body. A 401 drops the cached token.
   * @param method - The HTTP method.
   * @param url - The request URL.
   * @returns The status and body text.
   */
  const send = async (method: string, url: string): Promise<{ status: number; text: string }> => {
    const auth = await authorization()
    const { response, text } = await fetchText(
      url,
      { method, headers: { authorization: auth } },
      timeoutMs(),
    )
    if (response.status === 401) tokens.invalidate()
    return { status: response.status, text }
  }

  /**
   * Lists at most `maxResults` objects under this store's prefix.
   * @param bucket - The bucket.
   * @param params - Paging and field selection.
   * @returns The status and body text.
   */
  const list = (
    bucket: string,
    params: Record<string, string | undefined>,
  ): Promise<{ status: number; text: string }> =>
    send(
      'GET',
      urlFor(`${bucketPath(bucket)}/o`, {
        ...(keyPrefix ? { prefix: keyPrefix } : {}),
        delimiter: '/',
        ...params,
      }),
    )

  /**
   * After an object answered 404: throws when the bucket itself is missing (a 404 too, so the
   * two are told apart by a list on the bucket). Any other failure to look leaves the object
   * answer standing — a least-privilege account may not be allowed to look.
   * @param bucket - The bucket.
   */
  const assertBucketExists = async (bucket: string): Promise<void> => {
    let answer: { status: number; text: string }
    try {
      answer = await list(bucket, { maxResults: '1', fields: 'kind' })
    } catch (_error) {
      // The object answer stands: this check only adds the missing-bucket case.
      return
    }
    if (answer.status === 404) {
      throw new GcsApiError(
        404,
        {
          code: 404,
          message: `The bucket "${bucket}" does not exist.`,
          reason: 'bucketNotFound',
        },
        answer.text,
      )
    }
  }

  /**
   * Deletes an object the bond itself wrote while an abort was on its way. Best-effort: a
   * failure is logged, never thrown, so the abort still settles as an abort.
   * @param bucket - The bucket.
   * @param id - The object name.
   */
  const removeQuietly = async (bucket: string, id: string): Promise<void> => {
    try {
      const { status, text } = await send('DELETE', urlFor(objectPath(bucket, id)))
      if (status >= 300 && status !== 404) throw apiError(status, text)
    } catch (error) {
      reportFailure('abort-cleanup', error)
      logger.error(`Error deleting an aborted Cloud Storage upload (id: ${id})`, error)
    }
  }

  const upload = (
    fieldname: string,
    stream: NodeJS.ReadableStream,
    info: FileInfo,
    onError: (error: Error) => void,
  ): File => {
    const id = `${keyPrefix}${randomUUID()}`

    const filename = (info.filename ?? '').substring(0, 1023)
    const encoding = info.encoding.substring(0, 1023)
    const mimetype = info.mimeType.substring(0, 255)
    const refused = (error: Error): File => {
      // Drain the rejected stream: an unconsumed file stream stalls the multipart
      // parser (busboy pauses on backpressure), which hangs the whole request even
      // after the handler has responded with the error.
      stream.resume()
      onError(error)
      return { id, fieldname, filename, encoding, mimetype, size: 0, uploaded: false }
    }

    // Refuse the types a browser runs (stored XSS) unless the route allows them
    // (info.allowActiveTypes): the core's rule, the same for every provider. A refusal, not a
    // failure: receiveUploads() answers it 415.
    const refusal = blockedTypeRefusal(info)
    if (refusal) return refused(refusal)

    // Fail fast with an actionable message before any byte moves: a missing bucket or
    // credential otherwise surfaces later as an opaque 404/401 from Google.
    let bucket: string
    try {
      bucket = requireBucket()
      resolveCredentials(config.credentials, config.serviceAccountJson)
    } catch (error) {
      reportFailure('upload', error)
      return refused(error instanceof Error ? error : new Error(String(error)))
    }

    // Pipe through a PassThrough the bond controls: the request reads from it, while the
    // source's own `data` events (size accounting below) keep firing.
    const body = new PassThrough()
    body.on('error', (_error) => {
      // The request observes the failure through its reader. Also handle the event if
      // that reader has already finished or has yet to attach.
    })
    stream.pipe(body)

    const boundary = `molecule-gcs-${randomUUID()}`
    const contentType = storedContentType(mimetype)
    const metadata = {
      name: id,
      contentType,
      // A deliberate stored-XSS default: a browser opening the object's URL downloads it.
      contentDisposition: 'attachment',
      ...(config.storageClass ? { storageClass: config.storageClass } : {}),
    }
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
    )
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)

    let bodyEnded = false
    /** Why the bond itself stopped the upload: an abort, an over-limit file, or a source error. */
    let stopReason: Error | undefined
    let abortError: UploadAbortedError | undefined

    const parts = async function* (): AsyncGenerator<Uint8Array> {
      yield head
      for await (const chunk of body as AsyncIterable<Buffer | string>) {
        yield typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      }
      bodyEnded = true
      yield tail
    }
    const iterator = parts()
    const requestBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await iterator.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
      async cancel() {
        body.destroy()
      },
    })
    const controller = new AbortController()

    /**
     * Stops the in-flight request for a reason of the bond's own: the object is never
     * finalized, since its body never completes.
     * @param reason - Why the upload stops.
     */
    const stop = (reason: Error): void => {
      if (stopReason) return
      stopReason = reason
      stream.unpipe(body)
      body.destroy(reason)
      controller.abort(reason)
    }

    const uploadPromise = (async (): Promise<unknown> => {
      const auth = await authorization()
      const init: StreamingRequestInit = {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: auth,
          'content-type': `multipart/related; boundary=${boundary}`,
        },
        body: requestBody,
        duplex: 'half',
        signal: controller.signal,
      }
      const response = await fetch(
        urlFor(`/upload${bucketPath(bucket)}/o`, {
          uploadType: 'multipart',
          // Never overwrite: the request succeeds only if no object has this name yet.
          ifGenerationMatch: '0',
        }),
        init,
      )
      const text = await response.text()
      if (!response.ok) {
        if (response.status === 401) tokens.invalidate()
        throw apiError(response.status, text)
      }
      return parseJson(text)
    })().then(
      async () => {
        delete file.abort
        delete file.uploadPromise
        if (abortError) {
          // The object finished writing while the abort was on its way: remove it.
          await removeQuietly(bucket, id)
          throw abortError
        }
        file.uploaded = true
        file.location = `${resolveBaseUrl(config.baseUrl)}/${bucket}/${encodeObjectPath(id)}`
      },
      async (error: unknown) => {
        delete file.abort
        delete file.uploadPromise
        stream.unpipe(body)
        body.destroy()
        if (abortError) {
          // A request cut off after its whole body was sent may still have been finalized.
          if (bodyEnded) await removeQuietly(bucket, id)
          throw abortError
        }
        if (stopReason) {
          // An over-limit file or a source error: already passed to onError, not Google's fault.
          throw stopReason
        }
        reportFailure('upload', error)
        const failure = error instanceof Error ? error : new Error(String(error))
        onError(failure)
        throw failure
      },
    )
    uploadPromise.catch((_error) => {
      // Observed through onError or the caller's own await; never an unhandled rejection.
    })

    const file: File = {
      id,
      fieldname,
      filename,
      encoding,
      mimetype,
      size: 0,
      stream,
      abort: async () => {
        if (!abortError) {
          abortError = new UploadAbortedError()
          stop(abortError)
          // Drain what the parser still holds for this file.
          stream.resume()
        }
        try {
          await uploadPromise
        } catch (error) {
          if (error !== abortError) throw error
        }
      },
      uploadPromise,
      uploaded: false,
    }

    stream.on('data', (data: Buffer | string) => {
      file.size += data.length
    })

    stream.on('end', () => {
      delete file.stream
    })

    stream.on('error', (err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err))
      if (abortError || stopReason) return
      // Tear down the request too, or it would wait forever on a body that never ends.
      stop(error)
      onError(error)
    })

    stream.on('limit', () => {
      // busboy truncates the part and then ENDS it normally: stop the request first, so a
      // truncated object is never stored.
      const tooLarge = new UploadRefusedError(
        'uploads.error.streamLimitReached',
        undefined,
        'Stream limit reached.',
        413,
      )
      if (abortError || stopReason) return
      stop(tooLarge)
      onError(tooLarge)
    })

    return file
  }

  const abortUpload = async (file: File): Promise<void> => {
    if (file.stream) {
      file.stream.removeAllListeners('data')
      file.stream.removeAllListeners('limit')
      file.stream.removeAllListeners('end')
      delete file.stream
    }

    if (file.abort) {
      try {
        await file.abort()
      } catch (error) {
        logger.error(`Error aborting Cloud Storage upload (id: ${file.id})`, error)
      }
    }

    delete file.abort
    delete file.uploadPromise
  }

  const deleteFile = async (id: string): Promise<void> => {
    if (!isFileId(id)) return
    try {
      const bucket = requireBucket()
      const { status, text } = await send('DELETE', urlFor(objectPath(bucket, id)))
      if (status === 404) {
        // Already gone — unless the bucket itself is.
        await assertBucketExists(bucket)
        return
      }
      if (status >= 300) throw apiError(status, text)
    } catch (error) {
      reportFailure('delete', error)
      logger.error(`Error deleting Cloud Storage file (id: ${id})`, error)
      throw error
    }
  }

  const getFile = async (id: string): Promise<NodeJS.ReadableStream | null> => {
    if (!isFileId(id)) return null
    try {
      const bucket = requireBucket()
      const auth = await authorization()
      // The deadline covers the response headers only: a large body keeps streaming.
      const response = await withDeadline(timeoutMs(), (signal) =>
        fetch(urlFor(objectPath(bucket, id), { alt: 'media' }), {
          method: 'GET',
          redirect: 'error',
          headers: { authorization: auth },
          signal,
        }),
      )
      if (response.status === 404) {
        await response.body?.cancel()
        // GetFileHandler contract: `null` when the file does not exist so callers can 404;
        // a missing bucket is misconfiguration and must stay loud.
        await assertBucketExists(bucket)
        return null
      }
      if (!response.ok) {
        if (response.status === 401) tokens.invalidate()
        throw apiError(response.status, await response.text())
      }
      // lib.dom and node:stream/web declare the same runtime class under two names.
      return response.body
        ? Readable.fromWeb(response.body as NodeWebReadableStream<Uint8Array>)
        : Readable.from([])
    } catch (error) {
      reportFailure('get', error)
      throw error
    }
  }

  const headFile = async (id: string): Promise<GcsFileHead | null> => {
    if (!isFileId(id)) return null
    try {
      const bucket = requireBucket()
      const { status, text } = await send(
        'GET',
        urlFor(objectPath(bucket, id), { fields: HEAD_FIELDS }),
      )
      if (status === 404) {
        await assertBucketExists(bucket)
        return null
      }
      if (status >= 300) throw apiError(status, text)
      const parsed = parseJson(text)
      return toFileHead(isRecord(parsed) ? parsed : {})
    } catch (error) {
      reportFailure('head', error)
      throw error
    }
  }

  const listFiles = async (options: GcsListOptions = {}): Promise<GcsListResult> => {
    const maxResults = options.maxResults ?? 1000
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
      throw new RangeError(`maxResults must be an integer from 1 to 1000 (got ${maxResults}).`)
    }
    try {
      const bucket = requireBucket()
      const { status, text } = await list(bucket, {
        maxResults: String(maxResults),
        pageToken: options.pageToken,
        fields: `items(${HEAD_FIELDS}),nextPageToken`,
      })
      if (status >= 300) throw apiError(status, text)
      const parsed = parseJson(text)
      const items = isRecord(parsed) && Array.isArray(parsed.items) ? parsed.items : []
      const files: GcsListedFile[] = []
      for (const item of items) {
        if (isRecord(item) && typeof item.name === 'string' && isFileId(item.name)) {
          files.push({ id: item.name, ...toFileHead(item) })
        }
      }
      const nextPageToken =
        isRecord(parsed) && typeof parsed.nextPageToken === 'string'
          ? parsed.nextPageToken
          : undefined
      return { files, ...(nextPageToken ? { nextPageToken } : {}) }
    } catch (error) {
      reportFailure('list', error)
      throw error
    }
  }

  const getSignedUrl = async (
    id: string,
    options: GcsSignedUrlOptions = {},
  ): Promise<string | null> => {
    if (!isFileId(id)) return null
    const expiresInSeconds = options.expiresInSeconds ?? GCS_SIGNED_URL_DEFAULT_EXPIRES_SECONDS
    if (
      !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < 1 ||
      expiresInSeconds > GCS_SIGNED_URL_MAX_EXPIRES_SECONDS
    ) {
      throw new RangeError(
        `expiresInSeconds must be an integer from 1 to ${GCS_SIGNED_URL_MAX_EXPIRES_SECONDS} (got ${expiresInSeconds}).`,
      )
    }
    try {
      const bucket = requireBucket()
      const creds = resolveCredentials(config.credentials, config.serviceAccountJson)
      return createV4SignedUrl({
        baseUrl: resolveBaseUrl(config.baseUrl),
        bucket,
        objectName: id,
        method: 'GET',
        clientEmail: creds.clientEmail,
        expiresInSeconds,
        now: new Date(),
        queryParameters: {
          ...(options.filename
            ? { 'response-content-disposition': attachmentDisposition(options.filename) }
            : {}),
          ...(config.userProject ? { userProject: config.userProject } : {}),
        },
        sign: (stringToSign) => rsaSha256Sign(creds.privateKey, stringToSign),
      }).url
    } catch (error) {
      reportFailure('sign', error)
      throw error
    }
  }

  return {
    get bucket() {
      return config.bucket
    },
    async ping(): Promise<void> {
      // A one-object list: a real round trip that proves the credentials, the bucket and the
      // object permissions (a bucket metadata read needs a role uploads do not).
      try {
        const bucket = requireBucket()
        const { status, text } = await list(bucket, { maxResults: '1', fields: 'kind' })
        if (status >= 300) throw apiError(status, text)
      } catch (error) {
        reportFailure('ping', error)
        throw error
      }
    },
    async close(): Promise<void> {
      // Requests go through the global fetch: the only state held is the cached token.
      tokens.invalidate()
    },
    upload,
    abortUpload,
    deleteFile,
    getFile,
    headFile,
    listFiles,
    getSignedUrl,
  }
}

/**
 * Creates a Google Cloud Storage upload provider bound to one bucket — its own credentials,
 * endpoint, key prefix, storage class and billing project — independent of the default
 * env-configured `provider` and of every other instance.
 *
 * @param config - The store configuration.
 * @returns A provider for that store.
 * @throws {Error} When `keyPrefix` cannot be part of a Cloud Storage object name.
 */
export const createProvider = (config: GcsUploadsConfig): GcsUploadProvider => {
  const prefix = config.keyPrefix ?? ''
  if (/[\r\n]/.test(prefix) || prefix.startsWith('.well-known/acme-challenge/')) {
    throw new Error(
      'keyPrefix cannot contain a line break or start with .well-known/acme-challenge/ (Cloud Storage object naming rules).',
    )
  }
  if (Buffer.byteLength(prefix, 'utf8') + FILE_ID_SUFFIX_LENGTH > MAX_NAME_BYTES) {
    throw new Error(
      `keyPrefix is too long: a Cloud Storage object name is at most ${MAX_NAME_BYTES} bytes, and ${FILE_ID_SUFFIX_LENGTH} go to the id.`,
    )
  }
  return buildProvider(
    { ...config, ...(config.credentials ? { credentials: { ...config.credentials } } : {}) },
    false,
  )
}

/**
 * The default, env-configured instance. Built on first use so `process.env` has been
 * populated (e.g. by `resolveAll()`) first. Its bucket and billing project are read from the
 * environment at every operation.
 */
let _default: GcsUploadProvider | null = null

/**
 * Returns the default env-configured provider instance.
 * @returns The default instance.
 */
function getDefault(): GcsUploadProvider {
  if (!_default) {
    const envConfig: GcsUploadsConfig = {
      get bucket() {
        return process.env.GCS_BUCKET || ''
      },
      get userProject() {
        return process.env.GCS_PROJECT_ID || undefined
      },
    }
    _default = buildProvider(envConfig, true)
  }
  return _default
}

// Register the readiness probe once, when this bond is imported; the core queues it until a
// lifecycle provider is bonded.
registerLifecycleIntegration({
  ping: async () => {
    await provider.ping?.()
  },
})

/**
 * Streams a file upload to Cloud Storage (default provider) in one multipart request, under a
 * new UUID name in the bucket named by `GCS_BUCKET`.
 * @param fieldname - The form field name this file was submitted under.
 * @param stream - The readable stream of the uploaded file data.
 * @param info - File metadata (filename, encoding, mimeType) from the multipart parser.
 * @param onError - Callback invoked if the upload fails, is refused, or the stream exceeds its size limit.
 * @returns A `File` object with the upload's ID, metadata, and an `uploadPromise` that resolves on completion.
 */
export const upload = (
  fieldname: string,
  stream: NodeJS.ReadableStream,
  info: FileInfo,
  onError: (error: Error) => void,
): File => getDefault().upload(fieldname, stream, info, onError)

/**
 * Aborts an in-progress Cloud Storage upload (default provider). Cuts the request off before
 * its body completes, so the object is never stored; one that finished writing meanwhile is
 * deleted. The file's `uploadPromise` rejects with `UploadAbortedError` without invoking the
 * upload's `onError`.
 * @param file - The `File` object returned by `upload()`.
 */
export const abortUpload = (file: File): Promise<void> => getDefault().abortUpload(file)

/**
 * Deletes a file from Cloud Storage (default provider) by its id. Invalid ids are ignored and a
 * file already gone resolves; a missing bucket throws.
 * @param id - The file id (the object name).
 */
export const deleteFile = (id: string): Promise<void> => getDefault().deleteFile(id)

/**
 * Downloads a file from Cloud Storage (default provider) by its id.
 * @param id - The file id (the object name).
 * @returns A readable stream, or `null` if the id is invalid or the file does not exist.
 */
export const getFile = (id: string): Promise<NodeJS.ReadableStream | null> =>
  getDefault().getFile(id)

/**
 * The default Cloud Storage upload provider, configured from the environment (see
 * `configFromEnv()`): stores files in the bucket named by `GCS_BUCKET`, authenticated by
 * `GCS_SERVICE_ACCOUNT_JSON` (or `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY`). Use
 * `createProvider()` for additional stores.
 */
export const provider: GcsUploadProvider = {
  get bucket() {
    return getDefault().bucket
  },
  ping: async () => {
    await getDefault().ping?.()
  },
  close: async () => {
    await getDefault().close?.()
  },
  upload,
  abortUpload,
  deleteFile,
  getFile,
  headFile: (id: string) => getDefault().headFile(id),
  listFiles: (options?: GcsListOptions) => getDefault().listFiles(options),
  getSignedUrl: (id: string, options?: GcsSignedUrlOptions) =>
    getDefault().getSignedUrl(id, options),
}
