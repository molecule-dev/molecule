/**
 * Fastify multipart upload parser: busboy for one route's `multipart/form-data` body,
 * streaming each accepted file part to the route's storage.
 *
 * @module
 */

import { Readable } from 'node:stream'

import busboy from 'busboy'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'
import {
  DEFAULT_MAX_FIELD_BYTES,
  DEFAULT_MAX_FIELDS,
  DEFAULT_MAX_FILE_BYTES,
  describeUploadField,
  getParsedUploads,
  matchesUploadField,
  type Middleware,
  normalizeUrlencodedBody,
  parseUrlencodedStream,
  setParsedUploads,
  type StorageRefusal,
  type StoredUpload,
  type UploadParserFactory,
  type UploadParserOptions,
} from '@molecule/api-middleware-body-parser'

import type { FastifyBodyRequest } from './types.js'

const logger = getLogger()
const ABORT_SETTLE_MS = 5000

interface UploadResponse {
  statusCode?: number
  headersSent?: boolean
  status(code: number): UploadResponse
  json(body: unknown): void
  once?(event: string, listener: () => void): void
}

interface Refusal {
  status: number
  key: string
  values?: Record<string, string | number>
  defaultValue: string
}

/** Extracts a 4xx storage refusal when present; returns null for server faults. */
function storageRefusal(error: unknown): Refusal | null {
  if (!(error instanceof Error)) return null
  const { status, errorKey, values } = error as Partial<StorageRefusal>
  if (typeof status !== 'number' || status < 400 || status > 499) return null
  if (typeof errorKey !== 'string' || errorKey === '') return null
  return { status, key: errorKey, values, defaultValue: error.message }
}

/**
 * Formats a byte limit into a human-readable string (e.g. `5 MB`, `512 KB`).
 * @param bytes - The byte count.
 * @returns The formatted limit with unit.
 */
export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KB`
  return `${bytes} B`
}

/**
 * Checks whether a declared MIME type is permitted by the route's allowlist.
 * @param types - Accepted MIME types or wildcards (e.g. `'image/*'`).
 * @param mimeType - The part's declared MIME type.
 * @returns True when accepted.
 */
export function acceptsType(types: readonly string[] | undefined, mimeType: string): boolean {
  if (!types || types.length === 0) return true
  const declared = mimeType.split(';')[0].trim().toLowerCase()
  return types.some((type) => {
    const accepted = type.trim().toLowerCase()
    return accepted.endsWith('/*')
      ? declared.startsWith(accepted.slice(0, -1))
      : declared === accepted
  })
}

const isMultipartFormData = (contentType: string | string[] | undefined): boolean => {
  const value = Array.isArray(contentType) ? contentType[0] : contentType
  return /^multipart\/form-data(?:\s*;|$)/i.test(value ?? '')
}

const isUrlencodedFormData = (contentType: string | string[] | undefined): boolean => {
  const value = Array.isArray(contentType) ? contentType[0] : contentType
  return /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(value ?? '')
}

/** Resolves the underlying readable stream from a Fastify-adapted request. */
function resolveStream(
  req: FastifyBodyRequest,
): (Readable & { complete?: boolean; readableEnded?: boolean }) | null {
  if (req.raw && typeof req.raw.pipe === 'function') return req.raw
  if (req instanceof Readable) return req
  return null
}

/**
 * Creates a route-level multipart upload parser for Fastify using `busboy`.
 * Streams file parts directly to storage, enforces file/field limits and MIME allowlists,
 * and cleans up stored files when the upload or downstream handler fails (`statusCode >= 400`).
 * @param options - Route upload constraints and storage accessor.
 * @returns Middleware that parses multipart uploads and attaches stored files via `setParsedUploads`.
 */
export const uploadParserFactory: UploadParserFactory = <F extends StoredUpload>(
  options: UploadParserOptions<F>,
): Middleware => {
  const maxFiles = options.maxFiles ?? 1
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxFields = options.maxFields ?? DEFAULT_MAX_FIELDS
  const maxFieldBytes = options.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES
  const fieldLabel = describeUploadField(options.field)
  const limits = {
    files: maxFiles + 1,
    fileSize: maxFileBytes + 1,
    fields: maxFields,
    fieldSize: maxFieldBytes + 1,
    parts: maxFiles + 1 + maxFields,
  }

  return (rawReq, rawRes, next) => {
    const req = rawReq as FastifyBodyRequest
    const res = rawRes as UploadResponse
    const refuse = (refusal: Refusal): void => {
      res.status(refusal.status).json({
        error: t(refusal.key, refusal.values, { defaultValue: refusal.defaultValue }),
        errorKey: refusal.key,
      })
    }

    const contentType = req.headers?.['content-type']
    if (options.acceptUrlencoded && isUrlencodedFormData(contentType)) {
      const finishUrlencoded = (
        parsed: Record<string, string> | 'tooLarge' | 'malformed',
      ): void => {
        if (parsed === 'tooLarge') {
          refuse({
            status: 413,
            key: 'middleware.error.payloadTooLarge',
            defaultValue: 'The request is too large.',
          })
          return
        }
        if (parsed === 'malformed') {
          refuse({ status: 400, key: 'middleware.error.badRequest', defaultValue: 'Bad request.' })
          return
        }
        if (options.required !== false) {
          refuse({
            status: 400,
            key: 'middleware.error.fileMissing',
            values: { field: fieldLabel },
            defaultValue: `Send a file in the "${fieldLabel}" field.`,
          })
          return
        }
        req.body = parsed
        if (typeof options.field === 'string') setParsedUploads<F>(req, options.field, [])
        next()
      }

      const stream = resolveStream(req)
      if (!stream || stream.readableEnded) {
        if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
          finishUrlencoded(
            normalizeUrlencodedBody(req.body as Record<string, unknown>, {
              maxFields,
              maxFieldBytes,
            }),
          )
        } else {
          finishUrlencoded(Object.create(null) as Record<string, string>)
        }
        return
      }
      void parseUrlencodedStream(stream, { maxFields, maxFieldBytes }).then(finishUrlencoded)
      return
    }

    if (!req.headers || !isMultipartFormData(contentType)) {
      refuse({
        status: 415,
        key: 'middleware.error.notMultipart',
        values: { field: fieldLabel },
        defaultValue: `Send the file as multipart/form-data in the "${fieldLabel}" field.`,
      })
      return
    }

    const stream = resolveStream(req)
    if (!stream || stream.readableEnded) {
      next(
        new Error(
          'The upload body was already read before the upload parser ran: remove the other parser that reads multipart bodies on this route.',
        ),
      )
      return
    }

    let storage: ReturnType<typeof options.storage>
    try {
      storage = options.storage()
    } catch (error) {
      trackBondFailure({
        bond: 'middleware-body-parser-fastify',
        operation: 'storage',
        error: { name: 'StorageConfigurationError' },
      })
      stream.resume()
      next(error)
      return
    }

    let parser: busboy.Busboy
    try {
      parser = busboy({ headers: req.headers, limits })
    } catch (error) {
      logger.debug('upload parser: unreadable multipart headers', { error })
      stream.resume()
      refuse({ status: 400, key: 'middleware.error.badRequest', defaultValue: 'Bad request.' })
      return
    }

    const files: F[] = []
    const filesByField = new Map<string, F[]>()
    const stored = new Set<F>()
    const fields: Record<string, string> = Object.create(null)
    let state: 'reading' | 'failed' | 'done' = 'reading'
    const removed = new Set<F>()

    const discard = async (candidates: readonly F[] = files): Promise<void> => {
      await Promise.all(
        candidates.map(async (file) => {
          if (removed.has(file)) return
          removed.add(file)
          const abortAndSettle = async (): Promise<boolean> => {
            try {
              await storage.abortUpload(file)
            } catch (_error) {
              trackBondFailure({
                bond: 'middleware-body-parser-fastify',
                operation: 'abort',
                error: { name: 'StorageAbortError' },
              })
            }
            return (
              file.uploadPromise?.then(
                () => true,
                (_error: unknown) => false,
              ) ?? true
            )
          }
          let timer: NodeJS.Timeout | undefined
          try {
            const completed =
              stored.has(file) ||
              (await Promise.race([
                abortAndSettle(),
                new Promise<'unsettled'>((resolve) => {
                  timer = setTimeout(() => resolve('unsettled'), ABORT_SETTLE_MS).unref()
                }),
              ]))
            if (completed === 'unsettled') {
              const error = new Error('An aborted upload did not settle before cleanup')
              trackBondFailure({
                bond: 'middleware-body-parser-fastify',
                operation: 'cleanup',
                error,
              })
              logger.warn('upload parser: an aborted upload did not settle; deleting it', {
                id: file.id,
                error,
              })
            }
            if (completed) await storage.deleteFile(file.id)
          } catch (_error) {
            trackBondFailure({
              bond: 'middleware-body-parser-fastify',
              operation: 'cleanup',
              error: { name: 'StorageCleanupError' },
            })
          } finally {
            clearTimeout(timer)
          }
        }),
      )
    }

    const fail = (outcome: { refusal: Refusal } | { error: unknown } | 'disconnected'): void => {
      if (state !== 'reading') return
      state = 'failed'
      stream.unpipe(parser)
      stream.resume()
      void Promise.resolve()
        .then(() => discard())
        .then(() => {
          if (outcome === 'disconnected' || res.headersSent) return
          if ('refusal' in outcome) refuse(outcome.refusal)
          else next(outcome.error)
        })
    }

    const tooLarge: Refusal = {
      status: 413,
      key: 'middleware.error.fileTooLarge',
      values: { limit: formatByteLimit(maxFileBytes) },
      defaultValue: `The file is larger than ${formatByteLimit(maxFileBytes)}.`,
    }
    const fieldTooLarge: Refusal = {
      status: 413,
      key: 'middleware.error.payloadTooLarge',
      defaultValue: 'The request is too large.',
    }
    const malformed: Refusal = {
      status: 400,
      key: 'middleware.error.badRequest',
      defaultValue: 'Bad request.',
    }
    const tooManyFiles: Refusal = {
      status: 413,
      key: 'middleware.error.tooManyFiles',
      values: { max: maxFiles },
      defaultValue: `Too many files. The limit is ${maxFiles}.`,
    }

    parser.on('file', (fieldname, fileStream, info) => {
      fileStream.on('error', (error: unknown) => {
        logger.debug('upload parser: a file part ended early', { error })
        fail({ refusal: malformed })
      })
      if (state !== 'reading') {
        fileStream.resume()
        return
      }
      if (!matchesUploadField(options.field, fieldname)) {
        fileStream.resume()
        fail({
          refusal: {
            status: 400,
            key: 'middleware.error.unexpectedFile',
            values: { field: fieldname, expected: fieldLabel },
            defaultValue: `Send the file in the "${fieldLabel}" field, not "${fieldname}".`,
          },
        })
        return
      }
      if (files.length >= maxFiles) {
        fileStream.resume()
        fail({ refusal: tooManyFiles })
        return
      }
      if (!acceptsType(options.types, info.mimeType)) {
        fileStream.resume()
        const allowed = (options.types ?? []).join(', ')
        fail({
          refusal: {
            status: 415,
            key: 'middleware.error.fileTypeNotAllowed',
            values: { types: allowed },
            defaultValue: `This file type is not allowed. Allowed types: ${allowed}.`,
          },
        })
        return
      }
      fileStream.on('limit', () => fail({ refusal: tooLarge }))
      const failed = (error: unknown): void => {
        if (state !== 'reading') return
        const refusal = storageRefusal(error)
        if (!refusal) {
          trackBondFailure({
            bond: 'middleware-body-parser-fastify',
            operation: 'upload',
            error: { name: 'StorageUploadError' },
          })
        }
        fail(refusal ? { refusal } : { error })
      }
      let file: F
      try {
        file = storage.upload(fieldname, fileStream, info, failed)
      } catch (error) {
        fileStream.resume()
        failed(error)
        return
      }
      files.push(file)
      const list = filesByField.get(fieldname)
      if (list) list.push(file)
      else filesByField.set(fieldname, [file])
      file.uploadPromise?.then(() => stored.add(file), failed)
    })

    parser.on('field', (name, value, info) => {
      if (state !== 'reading') return
      if (info.nameTruncated || info.valueTruncated) {
        fail({ refusal: fieldTooLarge })
        return
      }
      fields[name] = value
    })

    parser.on('filesLimit', () => fail({ refusal: tooManyFiles }))
    parser.on('fieldsLimit', () => fail({ refusal: fieldTooLarge }))
    parser.on('partsLimit', () => fail({ refusal: fieldTooLarge }))
    parser.on('error', (error: unknown) => {
      logger.debug('upload parser: malformed multipart body', { error })
      fail({ refusal: malformed })
    })

    parser.on('close', () => {
      if (state !== 'reading') return
      if (files.length === 0 && options.required !== false) {
        fail({
          refusal: {
            status: 400,
            key: 'middleware.error.fileMissing',
            values: { field: fieldLabel },
            defaultValue: `Send a file in the "${fieldLabel}" field.`,
          },
        })
        return
      }
      void Promise.allSettled(files.map((file) => file.uploadPromise)).then(() => {
        if (state !== 'reading') return
        state = 'done'
        req.body = fields
        if (filesByField.size > 0) {
          for (const [field, fieldFiles] of filesByField) {
            setParsedUploads(req, field, fieldFiles)
          }
        } else if (typeof options.field === 'string') {
          setParsedUploads(req, options.field, [])
        }
        const listed = (): F[] => getParsedUploads<F>(req).filter((file) => files.includes(file))
        res.once?.('finish', () => {
          if ((res.statusCode ?? 200) >= 400) void discard(listed())
        })
        next()
      })
    })

    stream.on('close', () => {
      if (stream.complete === false) fail('disconnected')
    })

    stream.pipe(parser)
  }
}
