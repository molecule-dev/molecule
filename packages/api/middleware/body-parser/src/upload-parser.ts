/**
 * The route-level upload parser: the one place a `multipart/form-data` body is read.
 *
 * The app-wide body parser reads JSON and URL-encoded bodies and leaves a multipart body
 * unread, so a route's upload parser can stream its file parts to storage with that route's
 * own limits. (When the global parser drained multipart bodies itself, every upload route had
 * to be mounted before it, and one mounted after it waited forever for a body already read.)
 *
 * @module
 */

import { bond, get as bondGet } from '@molecule/api-bond'

import type { Middleware } from './parser.js'

/**
 * Form field matcher accepted by {@link UploadParserOptions.field}.
 *
 * - `string` — exact field name (e.g. `'avatar'`).
 * - `readonly string[]` — allowlist of field names (e.g. `['front', 'back']`).
 * - `RegExp` — pattern matched against each incoming file's field name (e.g. `/^attachment-\d+$/`).
 * - `(name: string) => boolean` — predicate returning `true` for accepted field names.
 */
export type UploadFieldMatcher = string | readonly string[] | RegExp | ((name: string) => boolean)

/**
 * Tests whether an incoming multipart file part's `fieldname` satisfies `matcher`.
 *
 * @param matcher - Configured field matcher.
 * @param fieldname - Incoming multipart field name.
 * @returns `true` if `fieldname` is accepted.
 */
export const matchesUploadField = (matcher: UploadFieldMatcher, fieldname: string): boolean => {
  if (typeof matcher === 'string') return fieldname === matcher
  if (Array.isArray(matcher)) return matcher.includes(fieldname)
  if (matcher instanceof RegExp) {
    if (matcher.global || matcher.sticky) matcher.lastIndex = 0
    return matcher.test(fieldname)
  }
  return Boolean((matcher as (name: string) => boolean)(fieldname))
}

/**
 * Formats an {@link UploadFieldMatcher} for human-readable validation messages.
 *
 * @param matcher - Configured field matcher.
 * @returns Display label for error interpolation.
 */
export const describeUploadField = (matcher: UploadFieldMatcher): string => {
  if (typeof matcher === 'string') return matcher
  if (Array.isArray(matcher)) return matcher.join(', ')
  if (matcher instanceof RegExp) return matcher.toString()
  return 'file'
}

/**
 * Validates and normalizes an already-parsed `application/x-www-form-urlencoded`
 * body object against `maxFields` and `maxFieldBytes`.
 *
 * @param body - Pre-parsed body record.
 * @param limits - Field count and byte-length ceilings.
 * @param limits.maxFields - Maximum number of text fields.
 * @param limits.maxFieldBytes - Maximum UTF-8 byte length per field value.
 * @returns Normalized `Record<string, string>` or `'tooLarge'` if any limit is exceeded.
 */
export const normalizeUrlencodedBody = (
  body: Record<string, unknown>,
  limits: { maxFields: number; maxFieldBytes: number },
): Record<string, string> | 'tooLarge' => {
  const entries = Object.entries(body)
  if (entries.length > limits.maxFields) return 'tooLarge'
  const fields: Record<string, string> = Object.create(null)
  for (const [key, rawValue] of entries) {
    const value =
      typeof rawValue === 'string'
        ? rawValue
        : Array.isArray(rawValue)
          ? String(rawValue[0] ?? '')
          : rawValue === undefined || rawValue === null
            ? ''
            : String(rawValue)
    if (Buffer.byteLength(value, 'utf8') > limits.maxFieldBytes) return 'tooLarge'
    fields[key] = value
  }
  return fields
}

/**
 * Reads and parses an `application/x-www-form-urlencoded` readable stream while
 * enforcing `maxFields` and `maxFieldBytes`.
 *
 * @param stream - Incoming request stream.
 * @param limits - Field count and byte-length ceilings.
 * @param limits.maxFields - Maximum number of fields.
 * @param limits.maxFieldBytes - Maximum UTF-8 byte length per field value.
 * @returns Parsed `Record<string, string>`, `'tooLarge'`, or `'malformed'`.
 */
export const parseUrlencodedStream = (
  stream: NodeJS.ReadableStream,
  limits: { maxFields: number; maxFieldBytes: number },
): Promise<Record<string, string> | 'tooLarge' | 'malformed'> =>
  new Promise((resolve) => {
    const maxTotalBytes = Math.min(
      64 * 1024 * 1024,
      Math.max(1024, limits.maxFields * (limits.maxFieldBytes + 256)),
    )
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (result: Record<string, string> | 'tooLarge' | 'malformed'): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxTotalBytes) {
        stream.resume()
        finish('tooLarge')
        return
      }
      chunks.push(buf)
    })
    stream.on('error', () => finish('malformed'))
    stream.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8')
      const params = new URLSearchParams(raw)
      const fields: Record<string, string> = Object.create(null)
      let count = 0
      for (const [key, value] of params.entries()) {
        if (!(key in fields)) {
          count += 1
          if (count > limits.maxFields) {
            finish('tooLarge')
            return
          }
          if (Buffer.byteLength(value, 'utf8') > limits.maxFieldBytes) {
            finish('tooLarge')
            return
          }
          fields[key] = value
        }
      }
      finish(fields)
    })
  })

/** What the parser tells storage about one file part, as the client declared it. */
export interface UploadPartInfo {
  /** The client's filename, `undefined` when it sent none. Never use it as a storage key. */
  filename: string | undefined
  /** The part's transfer encoding, e.g. `7bit`. */
  encoding: string
  /** The part's declared MIME type, e.g. `image/png`. The client chooses it. */
  mimeType: string
}

/** A file storage is receiving or has received. */
export interface StoredUpload {
  /** The storage id. */
  id: string
  /** Settles when the file is fully written; rejects when writing fails or is aborted. */
  uploadPromise?: Promise<void>
}

/**
 * An error a storage passes to `onError` to refuse a file rather than to report that storing it
 * failed (a type it will not keep): the parser answers `status` (4xx) with the message of
 * `errorKey` as JSON, as it answers its own refusals. `UploadRefusedError` from
 * `@molecule/api-uploads` has this shape.
 */
export interface StorageRefusal extends Error {
  /** The HTTP status to answer, 400-499. */
  status: number
  /** The translation key of the message. */
  errorKey: string
  /** The values the message interpolates. */
  values?: Record<string, string | number>
}

/**
 * Where an upload parser stores accepted file parts. The bonded uploads provider of
 * `@molecule/api-uploads` has this shape.
 */
export interface UploadStorage<F extends StoredUpload = StoredUpload> {
  /**
   * Start storing one file part.
   *
   * @param fieldname - The form field the part was sent in.
   * @param stream - The part's bytes.
   * @param info - What the client declared about the part.
   * @param onError - Called when storing fails, or with a {@link StorageRefusal} to refuse the
   *   file: the client gets that status, not a server error.
   * @returns The file being stored.
   */
  upload(
    fieldname: string,
    stream: NodeJS.ReadableStream,
    info: UploadPartInfo,
    onError: (error: Error) => void,
  ): F
  /**
   * Stop storing a file whose `uploadPromise` is still pending and remove what was written.
   *
   * @param file - The file being stored.
   */
  abortUpload(file: F): void | Promise<void>
  /**
   * Remove a stored file.
   *
   * @param id - Its storage id.
   */
  deleteFile(id: string): Promise<void>
}

/** The largest file a route accepts when it names no `maxFileBytes`: 10 MiB. */
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024

/** The most text fields a route accepts when it names no `maxFields`. */
export const DEFAULT_MAX_FIELDS = 20

/** The largest text field a route accepts when it names no `maxFieldBytes`: 64 KiB. */
export const DEFAULT_MAX_FIELD_BYTES = 64 * 1024

/**
 * What one route accepts. Anything outside it is refused before the handler runs. A bond applies
 * the `DEFAULT_*` limits above to the ones a route leaves out.
 *
 * `@molecule/api-uploads` declares the same fields (less `storage`) as `ReceiveUploadsOptions`, so a
 * route reads them in one place: change both together.
 */
export interface UploadParserOptions<F extends StoredUpload = StoredUpload> {
  /**
   * The form field(s) accepted for uploaded files: an exact field name, a list of
   * names, a `RegExp` (e.g. `/^attachment-\d+$/`), or a predicate `(name) => boolean`.
   * A file in any non-matching field is refused with 400.
   */
  field: UploadFieldMatcher
  /**
   * The largest file accepted, in bytes (default {@link DEFAULT_MAX_FILE_BYTES}, 10 MiB). A larger
   * one is refused with 413.
   */
  maxFileBytes?: number
  /** The most files accepted across matching fields (default 1). More are refused with 413. */
  maxFiles?: number
  /**
   * The MIME types accepted, as the client declares them (`'image/png'`, or `'image/*'` for a
   * whole family). Another type is refused with 415. Omit it to accept any type.
   */
  types?: readonly string[]
  /** When false, a request with no file passes with none; by default it is refused with 400. */
  required?: boolean
  /**
   * When true, also accept `application/x-www-form-urlencoded` requests (for example,
   * webhook endpoints that send URL-encoded bodies when there are no attachments and
   * multipart when attachments are present). Parses fields into `req.body` using the
   * same `maxFields` and `maxFieldBytes` limits. Defaults to `false`.
   */
  acceptUrlencoded?: boolean
  /** The most text fields accepted (default {@link DEFAULT_MAX_FIELDS}); they become `req.body`, as strings. */
  maxFields?: number
  /**
   * The largest text field, in bytes (default {@link DEFAULT_MAX_FIELD_BYTES}, 64 KiB). A larger one
   * is refused with 413.
   */
  maxFieldBytes?: number
  /** The storage for this request's files, read when a request arrives. */
  storage: () => UploadStorage<F>
}

/**
 * Creates a route's upload parser. It answers 415 for a body that is not multipart, 400 for a
 * malformed one, and stores accepted files only after the checks above pass. When any check
 * fails, storage fails, or the client disconnects, it removes every file it stored for the
 * request. The handler runs only when every file is fully stored.
 *
 * The parser goes on owning them after the handler starts. When the route answers with a status
 * of 400 or more, it removes the files the request still lists through {@link getParsedUploads}; a
 * 2xx or 3xx answer keeps them, and so does a client that goes away before the answer. Whatever removes
 * a stored file itself takes it off that list with {@link setParsedUploads}, so nothing removes
 * a file twice.
 */
export type UploadParserFactory = <F extends StoredUpload>(
  options: UploadParserOptions<F>,
) => Middleware

const BOND_TYPE_UPLOAD_FACTORY = 'middleware:body-parser:upload-factory'

/** Where an upload parser puts the files it stored, on the request. */
const UPLOADS_PROPERTY = 'uploads'

/**
 * Bonds the upload parser factory {@link createUploadParser} uses.
 *
 * @param factory - A body parser bond's upload parser factory.
 */
export const setUploadParserFactory = (factory: UploadParserFactory): void => {
  bond(BOND_TYPE_UPLOAD_FACTORY, factory)
}

/**
 * Gets the bonded upload parser factory.
 *
 * @returns The factory, or `null` if none has been bonded.
 */
export const getUploadParserFactory = (): UploadParserFactory | null =>
  bondGet<UploadParserFactory>(BOND_TYPE_UPLOAD_FACTORY) ?? null

/**
 * Creates a route's upload parser through the bonded factory. The factory is looked up on the
 * first request, so a router can be built before the bonds are wired.
 *
 * @param options - What the route accepts and where its files are stored.
 * @returns Middleware to put on the route, after its authentication check.
 * @throws {Error} On the first request, when no upload parser factory has been bonded.
 */
export const createUploadParser = <F extends StoredUpload>(
  options: UploadParserOptions<F>,
): Middleware => {
  let parser: Middleware | undefined
  return (req, res, next) => {
    if (!parser) {
      const factory = getUploadParserFactory()
      if (!factory) {
        next(
          new Error(
            'No upload parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express) and call setUploadParserFactory().',
          ),
        )
        return
      }
      parser = factory(options)
    }
    parser(req, res, next)
  }
}

/**
 * Records the files an upload parser stored for a request. Called by body parser bonds.
 *
 * @param req - The request.
 * @param field - The form field the files came in.
 * @param files - The stored files, in arrival order.
 */
export const setParsedUploads = <F extends StoredUpload>(
  req: unknown,
  field: string,
  files: F[],
): void => {
  const target = req as Record<string, Record<string, StoredUpload[]> | undefined>
  target[UPLOADS_PROPERTY] = { ...target[UPLOADS_PROPERTY], [field]: files }
}

/**
 * The files the route's upload parser stored for a request and that are still in storage: the
 * list the parser removes when the route fails after the upload. Whatever removes one of them
 * itself takes it off the list, with {@link setParsedUploads}.
 *
 * @param req - The request.
 * @param field - A form field name or {@link UploadFieldMatcher}, or every field when omitted.
 * @returns The stored files, in arrival order; empty when there are none.
 */
export const getParsedUploads = <F extends StoredUpload>(
  req: unknown,
  field?: UploadFieldMatcher,
): F[] => {
  const uploads = (req as Record<string, Record<string, F[]> | undefined> | null)?.[
    UPLOADS_PROPERTY
  ]
  if (!uploads) return []
  if (field === undefined) return Object.values(uploads).flat()
  if (typeof field === 'string') return uploads[field] ?? []
  const matched: F[] = []
  for (const [name, files] of Object.entries(uploads)) {
    if (matchesUploadField(field, name)) matched.push(...files)
  }
  return matched
}
