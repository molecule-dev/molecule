/**
 * Azure Blob Storage upload provider implementation.
 *
 * Streams uploads into block blobs over the Blob service REST API (global `fetch`, SharedKey
 * signing, no SDK). `createProvider()` builds an independent provider per container; the exported
 * `provider` (and the module-level `upload`/`abortUpload`/`deleteFile`/`getFile`) is the
 * default, env-configured instance.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type { FileInfo, UploadProvider } from '@molecule/api-uploads'
import {
  baseUploadType,
  blockedTypeRefusal,
  isInlineUploadType,
  UploadAbortedError,
  UploadRefusedError,
} from '@molecule/api-uploads'

import type { ResolvedAzureBlobConfig } from './config.js'
import { AZURE_BLOB_MAX_NAME_CHARS, configFromEnv, resolveConfig } from './config.js'
import { registerLifecycleIntegration } from './lifecycle.js'
import { buildBlobSasQuery } from './signing.js'
import type { AzureBlobRequest } from './transport.js'
import { azureApiError, azureFetch, discardBody } from './transport.js'
import type {
  AzureBlobFile,
  AzureBlobFileHead,
  AzureBlobPresignOptions,
  AzureBlobUploadsConfig,
} from './types.js'

const logger = getLogger()

const FILE_ID_SUFFIX_LENGTH = 36
const FILE_ID_SUFFIX_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** The most blocks Azure commits into one block blob. */
export const AZURE_BLOB_MAX_BLOCKS = 50_000

/** Seconds a `getPresignedUrl()` URL works when `expiresInSeconds` is not set (15 minutes). */
export const AZURE_BLOB_DEFAULT_PRESIGN_SECONDS = 900

/** The longest a `getPresignedUrl()` URL may work, in seconds (7 days). */
export const AZURE_BLOB_MAX_PRESIGN_SECONDS = 604_800

/** The most characters of a file's name that go into a presigned URL's `Content-Disposition`. */
const MAX_FILENAME_CHARS = 200

/**
 * An Azure Blob upload provider bound to one container. Implements `UploadProvider` and adds a
 * metadata lookup and blob URLs.
 */
export interface AzureBlobUploadProvider extends UploadProvider {
  /** The container this provider reads and writes (`''` when the default's is not configured). */
  readonly container: string
  /**
   * Streams a file into this container under a newly minted blob name (prefixed with
   * `keyPrefix` when set).
   * @param fieldname - The form field name this file was submitted under.
   * @param stream - The readable stream of the file data.
   * @param info - File metadata (filename, encoding, mimeType).
   * @param onError - Called if the upload fails, or the stream exceeds its size limit.
   * @returns The file record; its `id` is the full blob name.
   */
  upload(
    fieldname: string,
    stream: NodeJS.ReadableStream,
    info: FileInfo,
    onError: (error: Error) => void,
  ): AzureBlobFile
  /**
   * Aborts an in-progress upload and waits until what reached Azure is removed. The file's
   * `uploadPromise` rejects with `UploadAbortedError`.
   * @param file - The file record returned by `upload()`.
   */
  abortUpload(file: AzureBlobFile): Promise<void>
  /**
   * Downloads a file.
   * @param id - The file id returned by `upload()`.
   * @returns A readable stream, or `null` if the id is invalid or the blob does not exist.
   */
  getFile(id: string): Promise<NodeJS.ReadableStream | null>
  /**
   * Looks up a blob's size, ETag and modification time without downloading it.
   * @param id - The file id returned by `upload()` (includes any `keyPrefix`).
   * @returns The blob's metadata, or `null` if the id is invalid or the blob does not exist.
   */
  headFile(id: string): Promise<AzureBlobFileHead | null>
  /**
   * The blob's plain URL (what `file.location` holds). It carries no signature, so on a private
   * container (the default and the right setting) a browser gets 403 from it: serve the file
   * through your API's `getFile` route or hand out `getPresignedUrl()`.
   * @param id - The file id returned by `upload()`.
   * @returns The URL, or `null` if the id is invalid.
   */
  getUrl(id: string): string | null
  /**
   * A short-lived, read-only URL to the blob (a service SAS scoped to that one blob), for a
   * browser to download directly. By default it downloads as `application/octet-stream`; pass
   * `{ inline: true, type: file.mimetype }` to show an image, plain text, audio or video file. It
   * does not check that the blob exists, and it cannot be revoked before it expires.
   * @param id - The file id returned by `upload()`.
   * @param options - Expiry, filename and inline display.
   * @returns The URL, or `null` if the id is invalid.
   */
  getPresignedUrl(id: string, options?: AzureBlobPresignOptions): string | null
  /**
   * Proves the account key and the container with one `Get Container Properties` request.
   * Rejects when the container is missing or the credentials are wrong.
   */
  ping(): Promise<void>
}

/**
 * Coerces a thrown value to an `Error`.
 * @param value - The thrown value.
 * @returns The value itself when it is an `Error`, otherwise an `Error` with its string form.
 */
function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * A header value safe to send and to sign: printable ASCII only, runs of whitespace collapsed,
 * trimmed — so the value Azure canonicalizes is byte-for-byte the value that was signed.
 * @param value - The raw value (e.g. a client-declared MIME type).
 * @returns The cleaned value.
 */
function headerValue(value: string): string {
  return value
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Percent-encodes a blob name for a URL path, one segment at a time, keeping its `/` separators.
 * @param name - The blob name.
 * @returns The encoded path.
 */
function encodeBlobName(name: string): string {
  return name.split('/').map(encodeURIComponent).join('/')
}

/**
 * Builds a blob's URL.
 * @param config - The store configuration.
 * @param name - The blob name.
 * @param query - Query parameters (`comp`, `blockid`).
 * @returns The URL.
 */
function blobUrl(
  config: ResolvedAzureBlobConfig,
  name: string,
  query: Record<string, string> = {},
): URL {
  const url = new URL(`${config.baseUrl}/${config.container}/${encodeBlobName(name)}`)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  return url
}

/**
 * The id of the block at an index: base64 of a fixed-width label, as Azure requires every block
 * id of a blob to have the same length.
 * @param index - The block's position in the blob.
 * @returns The block id.
 */
function blockIdFor(index: number): string {
  return Buffer.from(`block-${String(index).padStart(6, '0')}`, 'utf8').toString('base64')
}

/**
 * Reads a fetch response body chunk by chunk as Buffers. When the consumer stops early (the
 * Node stream is destroyed), the body is cancelled so its connection is released.
 * @param body - The response body.
 * @yields {Buffer} Each chunk of the body.
 */
async function* webChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Buffer> {
  const reader = body.getReader()
  let finished = false
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) {
        finished = true
        return
      }
      yield Buffer.from(result.value.buffer, result.value.byteOffset, result.value.byteLength)
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch((_error) => {
        // Intentional noop — the consumer is gone; a body that fails to cancel is already closed.
      })
    }
  }
}

/**
 * `Content-Disposition` for a presigned URL, the name in ASCII and in UTF-8 (RFC 6266), exactly
 * as `sendUpload()` writes it. A lone UTF-16 surrogate becomes U+FFFD (a UTF-8 round trip).
 * @param kind - `attachment` or `inline`.
 * @param filename - The stored name, if any.
 * @returns The header value.
 */
function disposition(kind: 'attachment' | 'inline', filename: string | undefined): string {
  if (!filename) return kind
  const name = Buffer.from(filename.slice(0, MAX_FILENAME_CHARS), 'utf8').toString('utf8')
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/**
 * Builds a provider over a configuration resolved at every operation (so the env-driven default
 * keeps reading the environment per call).
 * @param getConfig - Returns the validated configuration; throws when it is missing or invalid.
 * @param keyPrefix - The blob name prefix of every id this provider mints and accepts.
 * @param getContainer - Returns the container name without throwing (`''` when unknown).
 * @returns The provider.
 */
function buildProvider(
  getConfig: () => ResolvedAzureBlobConfig,
  keyPrefix: string,
  getContainer: () => string,
): AzureBlobUploadProvider {
  /**
   * Checks that a blob name has this store's prefix and the suffix minted by `upload()`.
   * @param id - The blob name supplied by the caller.
   * @returns Whether the name can address a file stored by this provider.
   */
  const isFileId = (id: string): boolean => {
    if (typeof id !== 'string' || !id.startsWith(keyPrefix)) return false
    const suffix = id.slice(keyPrefix.length)
    return (
      suffix.length === FILE_ID_SUFFIX_LENGTH &&
      FILE_ID_SUFFIX_PATTERN.test(suffix) &&
      id.length <= AZURE_BLOB_MAX_NAME_CHARS
    )
  }

  const upload = (
    fieldname: string,
    stream: NodeJS.ReadableStream,
    info: FileInfo,
    onError: (error: Error) => void,
  ): AzureBlobFile => {
    const id = `${keyPrefix}${randomUUID()}`

    const filename = (info.filename ?? '').substring(0, 1023)
    const encoding = info.encoding.substring(0, 1023)
    const mimetype = info.mimeType.substring(0, 255)

    /**
     * Refuses the file before anything is sent: drains the stream (an unconsumed file stream
     * stalls the multipart parser) and reports the error.
     * @param error - Why the file is refused.
     * @returns A record whose `uploadPromise` rejects with the same error.
     */
    const refuse = (error: Error): AzureBlobFile => {
      stream.resume()
      const rejected = Promise.reject(error)
      rejected.catch((_error) => {
        // Reported through onError below; a caller may still await uploadPromise.
      })
      onError(error)
      return {
        id,
        fieldname,
        filename,
        encoding,
        mimetype,
        size: 0,
        uploaded: false,
        uploadPromise: rejected,
      }
    }

    // Refuse the types a browser runs (stored XSS) unless the route allows them
    // (info.allowActiveTypes): the core's rule, the same for every provider.
    const refusal = blockedTypeRefusal(info)
    if (refusal) return refuse(refusal)

    let config: ResolvedAzureBlobConfig
    try {
      config = getConfig()
    } catch (error) {
      // A missing secret (configNotConfiguredError → 503) or an invalid setting: fail fast with
      // the actionable message instead of a cryptic 403 from an unsigned request.
      return refuse(toError(error))
    }

    // Pipe through a PassThrough the bond controls: its async iterator gives the block reader
    // backpressure (a pending block request pauses the source), and destroying it on abort, a
    // source error or the size limit ends the reader without touching the caller's stream.
    const body = new PassThrough()
    body.on('error', (_error) => {
      // The block reader observes the failure through its iterator.
    })
    stream.pipe(body)

    const controller = new AbortController()
    let abortError: UploadAbortedError | undefined
    let reportedError: Error | undefined
    let blocksMayExist = false
    let blobMayExist = false
    const location = blobUrl(config, id).toString()
    const blobHeaders: Record<string, string> = {
      'x-ms-blob-content-type': headerValue(mimetype) || 'application/octet-stream',
      'x-ms-blob-content-disposition': 'attachment',
      ...(config.accessTier ? { 'x-ms-access-tier': config.accessTier } : {}),
    }

    /**
     * Sends one upload request, cancelled when the upload is aborted.
     * @param request - The request, without operation or signal.
     * @returns The response.
     */
    const send = (request: Omit<AzureBlobRequest, 'operation' | 'signal'>): Promise<Response> =>
      azureFetch(config, { ...request, operation: 'upload', signal: controller.signal })

    /**
     * Stages one block (`Put Block`).
     * @param block - The block's bytes.
     * @param index - The block's position.
     * @returns The staged block's id.
     */
    const putBlock = async (block: Buffer, index: number): Promise<string> => {
      if (index >= AZURE_BLOB_MAX_BLOCKS) {
        throw new Error(
          `The upload is larger than ${AZURE_BLOB_MAX_BLOCKS} blocks of ${config.blockSizeBytes} bytes: raise blockSizeBytes (@molecule/api-uploads-azure-blob).`,
        )
      }
      const blockId = blockIdFor(index)
      blocksMayExist = true
      const response = await send({
        method: 'PUT',
        url: blobUrl(config, id, { comp: 'block', blockid: blockId }),
        body: block,
      })
      if (!response.ok) {
        // A refused first block stored nothing; later refusals leave earlier blocks staged.
        if (index === 0) blocksMayExist = false
        throw await azureApiError('upload', response)
      }
      await discardBody(response)
      return blockId
    }

    /**
     * Commits the blob: one `Put Blob` when nothing was staged, else `Put Block List`.
     * @param request - The commit request.
     */
    const commit = async (
      request: Omit<AzureBlobRequest, 'operation' | 'signal' | 'method'>,
    ): Promise<void> => {
      blobMayExist = true
      const response = await send({ method: 'PUT', ...request })
      if (!response.ok) {
        blobMayExist = false
        throw await azureApiError('upload', response)
      }
      await discardBody(response)
    }

    /**
     * Reads the stream block by block and stores it. Holds at most one block (plus one chunk)
     * in memory.
     */
    const transfer = async (): Promise<void> => {
      const blockIds: string[] = []
      let pending: Buffer[] = []
      let pendingBytes = 0
      for await (const chunk of body) {
        const data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        pending.push(data)
        pendingBytes += data.length
        while (pendingBytes >= config.blockSizeBytes) {
          const joined = Buffer.concat(pending, pendingBytes)
          const rest = joined.subarray(config.blockSizeBytes)
          pending = rest.length > 0 ? [rest] : []
          pendingBytes = rest.length
          blockIds.push(await putBlock(joined.subarray(0, config.blockSizeBytes), blockIds.length))
        }
      }
      const tail = Buffer.concat(pending, pendingBytes)
      if (blockIds.length === 0) {
        await commit({
          url: blobUrl(config, id),
          headers: { 'x-ms-blob-type': 'BlockBlob', ...blobHeaders },
          body: tail,
        })
        return
      }
      if (tail.length > 0) blockIds.push(await putBlock(tail, blockIds.length))
      const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds
        .map((blockId) => `<Latest>${blockId}</Latest>`)
        .join('')}</BlockList>`
      await commit({
        url: blobUrl(config, id, { comp: 'blocklist' }),
        headers: { 'content-type': 'application/xml', ...blobHeaders },
        body: Buffer.from(xml, 'utf8'),
      })
    }

    /**
     * Removes what reached Azure, best-effort. Azure has no "abort upload" call: an empty
     * `Put Blob` drops every uncommitted block at once, and a `Delete Blob` removes the result
     * (or a blob whose commit may have landed).
     */
    const discard = async (): Promise<void> => {
      if (!blocksMayExist && !blobMayExist) return
      try {
        if (blocksMayExist) {
          const reset = await azureFetch(config, {
            operation: 'discard',
            method: 'PUT',
            url: blobUrl(config, id),
            headers: { 'x-ms-blob-type': 'BlockBlob' },
            body: Buffer.alloc(0),
          })
          if (!reset.ok) throw await azureApiError('discard', reset)
          await discardBody(reset)
        }
        const removed = await azureFetch(config, {
          operation: 'discard',
          method: 'DELETE',
          url: blobUrl(config, id),
        })
        if (!removed.ok && removed.status !== 404) throw await azureApiError('discard', removed)
        await discardBody(removed)
      } catch (error) {
        logger.error(`Error removing a partial Azure blob upload (id: ${id})`, error)
      }
    }

    /**
     * Runs the transfer and settles the file: stored, aborted, refused, or failed.
     */
    const settle = async (): Promise<void> => {
      try {
        await transfer()
      } catch (error) {
        if (abortError) {
          await discard()
          throw abortError
        }
        if (reportedError) {
          // A source error or the size limit, already passed to onError.
          await discard()
          throw reportedError
        }
        const failure = toError(error)
        // Stop reading the client's stream but drain it, so the multipart parser never stalls
        // on a file nobody consumes.
        stream.unpipe(body)
        stream.resume()
        onError(failure)
        await discard()
        throw failure
      }
      if (abortError) {
        await discard()
        throw abortError
      }
      file.uploaded = true
      file.location = location
    }

    const file: AzureBlobFile = {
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
          stream.unpipe(body)
          body.destroy(abortError)
          controller.abort(abortError)
        }
        try {
          await uploadPromise
        } catch (error) {
          if (error !== abortError) throw error
        }
      },
      uploaded: false,
    }

    const uploadPromise = settle().finally(() => {
      delete file.abort
    })
    uploadPromise.catch((_error) => {
      // Observed by the caller through uploadPromise and onError; never an unhandled rejection.
    })
    file.uploadPromise = uploadPromise

    stream.on('data', (data: Buffer | string) => {
      file.size += data.length
    })

    stream.on('end', () => {
      delete file.stream
    })

    stream.on('error', (err: unknown) => {
      if (abortError || reportedError) return
      const error = toError(err)
      reportedError = error
      // Tear down the piped body and any block request in flight, or the block reader would
      // wait forever on a stream that will never end.
      body.destroy(error)
      controller.abort(error)
      onError(error)
    })

    stream.on('limit', () => {
      if (abortError || reportedError) return
      // The parser cut the file at its size limit: never commit the truncated bytes.
      const error = new UploadRefusedError(
        'uploads.error.streamLimitReached',
        undefined,
        'Stream limit reached.',
        413,
      )
      reportedError = error
      stream.unpipe(body)
      stream.resume()
      body.destroy(error)
      controller.abort(error)
      onError(error)
    })

    return file
  }

  const abortUpload = async (file: AzureBlobFile): Promise<void> => {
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
        logger.error(`Error aborting Azure blob upload (id: ${file.id})`, error)
      }
    }

    delete file.abort
  }

  const deleteFile = async (id: string): Promise<void> => {
    if (!isFileId(id)) return
    const config = getConfig()
    try {
      const response = await azureFetch(config, {
        operation: 'delete',
        method: 'DELETE',
        url: blobUrl(config, id),
        headers: { 'x-ms-delete-snapshots': 'include' },
      })
      if (response.status === 404 && response.headers.get('x-ms-error-code') === 'BlobNotFound') {
        // Already gone: deleting is idempotent, as on every other provider.
        await discardBody(response)
        return
      }
      if (!response.ok) throw await azureApiError('delete', response)
      await discardBody(response)
    } catch (error) {
      logger.error(`Error deleting Azure blob (id: ${id})`, error)
      throw error
    }
  }

  const getFile = async (id: string): Promise<NodeJS.ReadableStream | null> => {
    if (!isFileId(id)) return null
    const config = getConfig()
    const response = await azureFetch(config, {
      operation: 'get',
      method: 'GET',
      url: blobUrl(config, id),
    })
    // GetFileHandler contract: resolve `null` when the blob does not exist so callers can 404,
    // and THROW for real failures. Keyed on Azure's BlobNotFound code — a missing container
    // (ContainerNotFound) or bad credentials are misconfiguration and must stay loud.
    if (response.status === 404 && response.headers.get('x-ms-error-code') === 'BlobNotFound') {
      await discardBody(response)
      return null
    }
    if (!response.ok) throw await azureApiError('get', response)
    return Readable.from(response.body ? webChunks(response.body) : [], { objectMode: false })
  }

  const headFile = async (id: string): Promise<AzureBlobFileHead | null> => {
    if (!isFileId(id)) return null
    const config = getConfig()
    const response = await azureFetch(config, {
      operation: 'head',
      method: 'HEAD',
      url: blobUrl(config, id),
    })
    // A HEAD response has no body, but Azure still names the error in x-ms-error-code, so a
    // missing container is told apart from a missing blob without a second request.
    if (response.status === 404 && response.headers.get('x-ms-error-code') === 'BlobNotFound') {
      return null
    }
    if (!response.ok) throw await azureApiError('head', response)
    const etag = response.headers.get('etag')
    const modified = response.headers.get('last-modified')
    const lastModified = modified ? new Date(modified) : undefined
    return {
      bytes: Number(response.headers.get('content-length') ?? 0) || 0,
      ...(etag ? { etag } : {}),
      ...(lastModified && !Number.isNaN(lastModified.getTime()) ? { lastModified } : {}),
    }
  }

  const getUrl = (id: string): string | null => {
    if (!isFileId(id)) return null
    return blobUrl(getConfig(), id).toString()
  }

  const getPresignedUrl = (id: string, options: AzureBlobPresignOptions = {}): string | null => {
    if (!isFileId(id)) return null
    const expiresIn = options.expiresInSeconds ?? AZURE_BLOB_DEFAULT_PRESIGN_SECONDS
    if (
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0 ||
      expiresIn > AZURE_BLOB_MAX_PRESIGN_SECONDS
    ) {
      throw new RangeError(
        `expiresInSeconds must be greater than 0 and at most ${AZURE_BLOB_MAX_PRESIGN_SECONDS} (got ${String(expiresIn)}).`,
      )
    }
    const config = getConfig()
    const url = blobUrl(config, id)
    // Same rule as sendUpload(): inline only for a type a browser cannot run; anything else is
    // an application/octet-stream attachment, whatever the stored type claims.
    const inline = options.inline === true && !!options.type && isInlineUploadType(options.type)
    const query = buildBlobSasQuery(config.credentials, {
      container: config.container,
      blobName: id,
      permissions: 'r',
      expiresOn: new Date(Date.now() + Math.round(expiresIn * 1000)),
      ...(url.protocol === 'https:' ? { protocol: 'https' as const } : {}),
      contentDisposition: disposition(inline ? 'inline' : 'attachment', options.filename),
      contentType: inline ? baseUploadType(options.type ?? '') : 'application/octet-stream',
    })
    return `${url.toString()}?${query}`
  }

  return {
    get container() {
      return getContainer()
    },
    async ping(): Promise<void> {
      // Get Container Properties: a real signed round trip that proves the key and the
      // container, unlike reading config which proves nothing.
      const config = getConfig()
      const url = new URL(`${config.baseUrl}/${config.container}`)
      url.searchParams.set('restype', 'container')
      const response = await azureFetch(config, { operation: 'ping', method: 'HEAD', url })
      if (!response.ok) throw await azureApiError('ping', response)
      await discardBody(response)
    },
    upload,
    abortUpload,
    deleteFile,
    getFile,
    headFile,
    getUrl,
    getPresignedUrl,
  }
}

/**
 * Creates an Azure Blob upload provider bound to one container — its own account, key,
 * endpoint, key prefix, block size and access tier — independent of the default env-configured
 * `provider` and of every other instance. The configuration is validated now (a bad account
 * name, key, container, endpoint or prefix throws here, never at the first upload) and nothing
 * is read from the environment.
 *
 * @param config - The store configuration.
 * @returns A provider for that container.
 * @throws {Error} When the configuration is invalid.
 */
export const createProvider = (config: AzureBlobUploadsConfig): AzureBlobUploadProvider => {
  const resolved = resolveConfig(config)
  return buildProvider(
    () => resolved,
    resolved.keyPrefix,
    () => resolved.container,
  )
}

/**
 * The default, env-configured instance. Built on first use; its configuration is read from the
 * environment and validated at every operation.
 */
let _default: AzureBlobUploadProvider | null = null

/**
 * Returns the default env-configured provider instance.
 * @returns The default instance.
 */
function getDefault(): AzureBlobUploadProvider {
  if (!_default) {
    _default = buildProvider(
      () => resolveConfig(configFromEnv()),
      '',
      () => process.env.AZURE_STORAGE_CONTAINER?.trim() ?? '',
    )
  }
  return _default
}

/**
 * Streams a file upload to Azure Blob Storage (default provider): a single `Put Blob` for a file
 * smaller than one block, otherwise staged `Put Block` requests committed by `Put Block List`.
 * The blob is named with a fresh UUID and stored with `Content-Disposition: attachment`.
 * @param fieldname - The form field name this file was submitted under.
 * @param stream - The readable stream of the uploaded file data.
 * @param info - File metadata (filename, encoding, mimeType) from the multipart parser.
 * @param onError - Callback invoked if the upload fails or the stream exceeds its size limit.
 * @returns An `AzureBlobFile` with the upload's id, metadata, and an `uploadPromise` that resolves on completion.
 */
export const upload = (
  fieldname: string,
  stream: NodeJS.ReadableStream,
  info: FileInfo,
  onError: (error: Error) => void,
): AzureBlobFile => getDefault().upload(fieldname, stream, info, onError)

/**
 * Aborts an in-progress upload (default provider): cancels the in-flight request, removes what
 * reached Azure, and rejects the file's `uploadPromise` with `UploadAbortedError` without
 * invoking the upload's `onError`.
 * @param file - The `AzureBlobFile` returned by `upload()`.
 */
export const abortUpload = (file: AzureBlobFile): Promise<void> => getDefault().abortUpload(file)

/**
 * Deletes a blob (default provider), snapshots included. Invalid ids and blobs that are already
 * gone resolve without error.
 * @param id - The file id (blob name).
 */
export const deleteFile = (id: string): Promise<void> => getDefault().deleteFile(id)

/**
 * Downloads a blob (default provider).
 * @param id - The file id (blob name).
 * @returns A readable stream, or `null` if the id is invalid or the blob does not exist.
 */
export const getFile = (id: string): Promise<NodeJS.ReadableStream | null> =>
  getDefault().getFile(id)

/**
 * The default Azure Blob upload provider, configured from the environment (see
 * `configFromEnv()`): stores files in the container named by `AZURE_STORAGE_CONTAINER`. Use
 * `createProvider()` for additional containers or accounts.
 */
export const provider: AzureBlobUploadProvider = {
  get container() {
    return getDefault().container
  },
  ping: () => getDefault().ping(),
  upload,
  abortUpload,
  deleteFile,
  getFile,
  headFile: (id: string) => getDefault().headFile(id),
  getUrl: (id: string) => getDefault().getUrl(id),
  getPresignedUrl: (id: string, options?: AzureBlobPresignOptions) =>
    getDefault().getPresignedUrl(id, options),
}

// Register the readiness probe once, when this bond is imported; the core queues it until a
// lifecycle provider is bonded.
registerLifecycleIntegration({ ping: () => provider.ping() })
