import { t } from '@molecule/api-i18n'
import type {
  JsonParserFactory,
  JsonParserOptions,
  Middleware,
} from '@molecule/api-middleware-body-parser'

interface BodyRequest {
  fetchRequest: Request
  body?: unknown
  rawBody?: string
}

interface ErrorResponse {
  status(code: number): ErrorResponse
  send(body: unknown): void
}

const megabyte = 1024 * 1024
const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** A request exceeded the parser’s byte or field limit. */
class PayloadTooLarge extends Error {}

/** Converts an Express-style body limit into a positive byte count. */
function byteLimit(limit: number | string): number {
  const match = /^([\d.]+)\s*(b|kb|mb|gb)?$/i.exec(String(limit))
  const units = { b: 1, kb: 1024, mb: megabyte, gb: megabyte * 1024 }
  const bytes = match
    ? Math.floor(Number(match[1]) * units[(match[2]?.toLowerCase() ?? 'b') as keyof typeof units])
    : NaN
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    throw new RangeError('Invalid request body limit.')
  return bytes
}

/** Reads and decodes a Fetch stream under a hard byte limit. */
async function readBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get('content-length')) > limit) throw new PayloadTooLarge()
  const reader = request.body?.getReader()
  if (!reader) return ''
  let total = 0
  let body = ''
  // Decoder state belongs to this request because a Unicode character can span two chunks.
  const text = new TextDecoder(decoder.encoding)
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return body + text.decode()
      total += chunk.value.byteLength
      if (total > limit) {
        void reader.cancel().catch((_error) => {
          // The stream may have been canceled by the client already.
        })
        throw new PayloadTooLarge()
      }
      body += text.decode(chunk.value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/** Matches an incoming media type against the parser configuration. */
function matchesType(actual: string, offered: string): boolean {
  const [type, subtype] = offered.toLowerCase().split('/')
  const [actualType, actualSubtype] = actual.split('/')
  if (!type || !subtype || !actualType || !actualSubtype) return actual === offered.toLowerCase()
  if (type !== '*' && type !== actualType) return false
  if (subtype.startsWith('*+')) return actualSubtype.endsWith(subtype.slice(1))
  return subtype === '*' || subtype === actualSubtype
}

/** Decodes bounded form fields with the default Express bond’s JSON-field convention. */
function parseForm(raw: string): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null)
  let fields = 0
  for (const [name, value] of new URLSearchParams(raw)) {
    if (++fields > 100 || encoder.encode(value).byteLength > megabyte) throw new PayloadTooLarge()
    try {
      data[name] = JSON.parse(value)
    } catch (_error) {
      // A regular string form field is also valid.
      data[name] = value
    }
  }
  return data
}

/** Creates the global or route-specific body parsing middleware. */
function parser(options: JsonParserOptions, parseForms: boolean): Middleware {
  const limit = byteLimit(options.limit ?? (parseForms ? '2mb' : '100kb'))
  const jsonTypes = [options.type ?? 'application/json'].flat()
  return async (request, response, next) => {
    const req = request as BodyRequest
    const res = response as ErrorResponse
    const type = (req.fetchRequest.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const form = parseForms && type === 'application/x-www-form-urlencoded'

    if (
      req.body !== undefined ||
      (!form && !jsonTypes.some((offered) => matchesType(type, offered)))
    ) {
      req.body ??= {}
      next()
      return
    }

    try {
      const raw = await readBody(req.fetchRequest, limit)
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
      const statusCode = sizeError ? 413 : 400
      const errorKey = sizeError
        ? 'middleware.error.payloadTooLarge'
        : 'middleware.error.badRequest'
      const defaultValue = sizeError ? 'The request is too large.' : 'Bad request.'
      const message = t(errorKey, undefined, { defaultValue })
      if (!form) {
        // Tag the failure like the Express and Fastify bonds, so the server answers 400 or 413
        // instead of a 500. Never forward parser diagnostics, which can include request fragments.
        next(Object.assign(new Error(message), { statusCode, errorKey }))
        return
      }
      res.status(statusCode).send({ error: message, errorKey })
      return
    }
    next()
  }
}

/** Parses bounded JSON and URL-encoded bodies, leaving multipart streams for the route. */
export const provider: Middleware = parser({}, true)

/** Creates bounded JSON middleware with the options used by the Express bond. */
export const jsonParserFactory: JsonParserFactory = (options = {}) => parser(options, false)
