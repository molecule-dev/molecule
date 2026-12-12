import { Readable } from 'node:stream'

import { t } from '@molecule/api-i18n'
import type {
  JsonParserFactory,
  JsonParserOptions,
  Middleware,
} from '@molecule/api-middleware-body-parser'

import type { FastifyBodyRequest, RawParserOptions } from './types.js'

interface ErrorResponse {
  status(code: number): ErrorResponse
  send(body: unknown): void
}

interface TaggedBodyError extends Error {
  statusCode: number
  errorKey: string
}

const MEGABYTE = 1024 * 1024
const FORM_MAX_FIELDS = 100
const FORM_MAX_FIELD_BYTES = MEGABYTE
const FORM_MAX_TOTAL_BYTES = 2 * MEGABYTE

/** A request exceeded the parser's byte or field limit. */
class PayloadTooLarge extends Error {}

/** Converts an Express-style body limit into a positive byte count. */
function byteLimit(limit: number | string): number {
  const match = /^([\d.]+)\s*(b|kb|mb|gb)?$/i.exec(String(limit))
  const units = { b: 1, kb: 1024, mb: MEGABYTE, gb: MEGABYTE * 1024 }
  const bytes = match
    ? Math.floor(Number(match[1]) * units[(match[2]?.toLowerCase() ?? 'b') as keyof typeof units])
    : NaN
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new RangeError('Invalid request body limit.')
  }
  return bytes
}

/** Extracts a single header string from Node's incoming headers map. */
function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

/** Matches an incoming media type against a configured MIME pattern. */
function matchesType(actual: string, offered: string): boolean {
  const [type, subtype] = offered.toLowerCase().split('/')
  const [actualType, actualSubtype] = actual.split('/')
  if (!type || !subtype || !actualType || !actualSubtype) return actual === offered.toLowerCase()
  if (type !== '*' && type !== actualType) return false
  if (subtype.startsWith('*+')) return actualSubtype.endsWith(subtype.slice(1))
  return subtype === '*' || subtype === actualSubtype
}

/** Checks whether a content type is a URL-encoded HTML form submission. */
export const isUrlEncoded = (contentType?: string): boolean =>
  /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType ?? '')

/** Checks whether a content type is multipart so route upload parsers can stream it. */
export const isMultipartBody = (contentType?: string): boolean =>
  /^multipart\//i.test(contentType ?? '')

/** Resolves the readable byte stream from a Fastify-adapted request. */
function resolveStream(req: FastifyBodyRequest): Readable | null {
  if (req.raw && typeof req.raw.on === 'function') return req.raw
  if (req instanceof Readable) return req
  return null
}

/** Reads a Node readable stream into a single buffer under a strict byte ceiling. */
async function readStreamBytes(
  stream: Readable,
  limit: number,
  contentLengthHeader?: string | string[],
): Promise<Buffer> {
  const declared = Number(headerValue(contentLengthHeader))
  if (Number.isFinite(declared) && declared > limit) {
    stream.resume()
    throw new PayloadTooLarge()
  }
  if (stream.readableEnded) return Buffer.alloc(0)

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const finish = (err?: Error, value?: Buffer): void => {
      if (settled) return
      settled = true
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
      stream.removeListener('aborted', onAbort)
      if (err) reject(err)
      else resolve(value ?? Buffer.alloc(0))
    }

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > limit) {
        stream.resume()
        finish(new PayloadTooLarge())
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      finish(undefined, chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total))
    }

    const onError = (error: Error): void => {
      finish(error)
    }

    const onAbort = (): void => {
      finish(new Error('Request aborted before body completed.'))
    }

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    stream.on('aborted', onAbort)
  })
}

/** Decodes bounded URL-encoded form fields with Molecule's JSON-field convention. */
function parseForm(raw: string): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null)
  let fields = 0
  let totalBytes = 0
  for (const [name, value] of new URLSearchParams(raw)) {
    if (++fields > FORM_MAX_FIELDS) throw new PayloadTooLarge()
    const fieldBytes = Buffer.byteLength(value, 'utf8')
    if (fieldBytes > FORM_MAX_FIELD_BYTES) throw new PayloadTooLarge()
    totalBytes += Buffer.byteLength(name, 'utf8') + fieldBytes
    if (totalBytes > FORM_MAX_TOTAL_BYTES) throw new PayloadTooLarge()
    try {
      data[name] = JSON.parse(value)
    } catch (_error) {
      // Plain string form values are valid alongside JSON-encoded fields.
      data[name] = value
    }
  }
  return data
}

/** Creates a deliberately-tagged client body error for the Fastify error handler. */
function taggedClientError(
  statusCode: 400 | 413,
  errorKey: string,
  defaultValue: string,
): TaggedBodyError {
  const message = t(errorKey, undefined, { defaultValue })
  const error = new Error(message) as TaggedBodyError
  error.statusCode = statusCode
  error.errorKey = errorKey
  return error
}

/** Creates the global or route-specific JSON / URL-encoded body parsing middleware. */
function createParser(options: JsonParserOptions, parseForms: boolean): Middleware {
  const limit = byteLimit(options.limit ?? (parseForms ? '2mb' : '100kb'))
  const jsonTypes = [options.type ?? 'application/json'].flat()
  return async (request, response, next) => {
    const req = request as FastifyBodyRequest
    const res = response as ErrorResponse
    if (!req.headers) {
      req.body ??= {}
      next()
      return
    }

    const rawContentType = headerValue(req.headers['content-type'])
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase()

    if (isMultipartBody(rawContentType)) {
      req.body ??= {}
      next()
      return
    }

    const form = parseForms && isUrlEncoded(rawContentType)
    const matchesJson = jsonTypes.some((offered) => matchesType(mediaType, offered))

    if (req.body !== undefined || (!form && !matchesJson)) {
      req.body ??= {}
      next()
      return
    }

    const stream = resolveStream(req)
    if (!stream) {
      req.body = {}
      next()
      return
    }

    try {
      const buffer = await readStreamBytes(stream, limit, req.headers['content-length'])
      const raw = buffer.toString('utf8')
      if (form) {
        req.body = parseForm(raw)
      } else {
        if (parseForms && raw) req.rawBody = raw
        if (raw && options.strict !== false && !/^[\x20\t\r\n]*[[{]/.test(raw)) {
          throw new SyntaxError('JSON request must contain an object or array.')
        }
        req.body = raw ? JSON.parse(raw) : {}
      }
    } catch (error) {
      const sizeError = error instanceof PayloadTooLarge
      const errorKey = sizeError
        ? 'middleware.error.payloadTooLarge'
        : 'middleware.error.badRequest'
      const defaultValue = sizeError ? 'The request is too large.' : 'Bad request.'
      if (!form) {
        next(taggedClientError(sizeError ? 413 : 400, errorKey, defaultValue))
        return
      }
      res
        .status(sizeError ? 413 : 400)
        .send({ error: t(errorKey, undefined, { defaultValue }), errorKey })
      return
    }
    next()
  }
}

/**
 * Global Fastify body parser middleware provider.
 * Parses bounded JSON (capturing `req.rawBody`) and URL-encoded bodies while leaving
 * multipart bodies unread for route-level upload parsers.
 */
export const provider: Middleware = createParser({}, true)

/**
 * Creates a JSON body parser middleware with custom options (limit, strict mode, content type).
 * @param options - JSON parsing options.
 * @returns Middleware that parses JSON request bodies for the Fastify server.
 */
export const jsonParserFactory: JsonParserFactory = (options = {}) => createParser(options, false)

/**
 * Creates a raw Buffer body parser middleware (for webhooks and binary payloads).
 * Captures the raw `Buffer` on `req.body` and UTF-8 text on `req.rawBody`.
 * @param options - Optional byte limit and content-type filter.
 * @returns Middleware that buffers matching raw request bodies under a strict size limit.
 */
export function rawParserFactory(options: RawParserOptions = {}): Middleware {
  const limit = byteLimit(options.limit ?? '100kb')
  const rawTypes = [options.type ?? 'application/octet-stream'].flat()
  return async (request, _response, next) => {
    const req = request as FastifyBodyRequest
    if (!req.headers) {
      req.body ??= Buffer.alloc(0)
      next()
      return
    }
    const rawContentType = headerValue(req.headers['content-type'])
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase()
    if (req.body !== undefined || !rawTypes.some((offered) => matchesType(mediaType, offered))) {
      next()
      return
    }
    const stream = resolveStream(req)
    if (!stream) {
      req.body = Buffer.alloc(0)
      next()
      return
    }
    try {
      const buffer = await readStreamBytes(stream, limit, req.headers['content-length'])
      req.body = buffer
      if (buffer.byteLength > 0) req.rawBody = buffer.toString('utf8')
    } catch (error) {
      const sizeError = error instanceof PayloadTooLarge
      next(
        taggedClientError(
          sizeError ? 413 : 400,
          sizeError ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest',
          sizeError ? 'The request is too large.' : 'Bad request.',
        ),
      )
      return
    }
    next()
  }
}
