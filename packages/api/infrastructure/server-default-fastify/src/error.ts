import { captureException } from '@molecule/api-error-tracking'
import { logger } from '@molecule/api-logger'

import type { ResourceResponse } from './response.js'
import type { FastifyAdaptedRequest } from './types.js'

/** A deliberately-tagged Molecule error mapped to an explicit HTTP status and error key. */
export interface TaggedError {
  /** HTTP status code (400-599). */
  statusCode: number
  /** Machine-readable i18n error key. */
  errorKey: string
  /** Safe user-facing error message. */
  message: string
}

const CLIENT_ERROR_CODES: Record<string, TaggedError> = {
  FST_ERR_CTP_INVALID_JSON_BODY: {
    statusCode: 400,
    errorKey: 'middleware.error.badRequest',
    message: 'Bad request.',
  },
  FST_ERR_CTP_EMPTY_JSON_BODY: {
    statusCode: 400,
    errorKey: 'middleware.error.badRequest',
    message: 'Bad request.',
  },
  FST_ERR_CTP_BODY_TOO_LARGE: {
    statusCode: 413,
    errorKey: 'middleware.error.payloadTooLarge',
    message: 'The request is too large.',
  },
  FST_ERR_CTP_INVALID_MEDIA_TYPE: {
    statusCode: 415,
    errorKey: 'middleware.error.badRequest',
    message: 'Unsupported media type.',
  },
  'entity.parse.failed': {
    statusCode: 400,
    errorKey: 'middleware.error.badRequest',
    message: 'Bad request.',
  },
  'entity.too.large': {
    statusCode: 413,
    errorKey: 'middleware.error.payloadTooLarge',
    message: 'The request is too large.',
  },
}

/**
 * Classifies a thrown value for the terminal Fastify error handler.
 * Returns a {@link TaggedError} only for values deliberately tagged with BOTH an integer
 * HTTP `statusCode` (400-599) and a string `errorKey`, or known Fastify/body-parser client errors.
 * Returns `null` for everything else so untagged errors map to a sanitized 500 response.
 * @param error - The thrown or forwarded error value.
 * @returns The classified tagged error, or `null`.
 */
export function classifyTaggedError(error: unknown): TaggedError | null {
  if (typeof error !== 'object' || error === null) return null
  const candidate = error as {
    statusCode?: unknown
    errorKey?: unknown
    message?: unknown
    code?: unknown
    type?: unknown
  }
  if (
    typeof candidate.statusCode === 'number' &&
    Number.isInteger(candidate.statusCode) &&
    candidate.statusCode >= 400 &&
    candidate.statusCode <= 599 &&
    typeof candidate.errorKey === 'string' &&
    candidate.errorKey.length > 0
  ) {
    return {
      statusCode: candidate.statusCode,
      errorKey: candidate.errorKey,
      message: typeof candidate.message === 'string' ? candidate.message : 'Error',
    }
  }
  if (typeof candidate.code === 'string' && Object.hasOwn(CLIENT_ERROR_CODES, candidate.code)) {
    return CLIENT_ERROR_CODES[candidate.code]
  }
  if (typeof candidate.type === 'string' && Object.hasOwn(CLIENT_ERROR_CODES, candidate.type)) {
    return CLIENT_ERROR_CODES[candidate.type]
  }
  return null
}

/**
 * Writes a sanitized error response matching Molecule's Express and Hono error conventions.
 * Never exposes stack traces or untagged library error messages in HTTP responses.
 * @param error - The thrown or forwarded error.
 * @param request - The adapted Molecule request (method and pathname only are sent to error tracking).
 * @param response - The adapted Molecule response to populate.
 */
export function sendSanitizedError(
  error: unknown,
  request: FastifyAdaptedRequest,
  response: ResourceResponse,
): void {
  if (response.sent) return
  // Never leak credentials or cookies queued by a handler before it failed.
  response.removeHeader('authorization')
  response.removeHeader('set-cookie')
  response.removeHeader('content-length')
  response.clearCookies()

  if (typeof error === 'string' && /^Unauthorized\.?$/.test(error)) {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.status(401).send(error)
    return
  }

  const tagged = classifyTaggedError(error)
  if (tagged) {
    if (tagged.statusCode >= 500) {
      logger.warn(tagged.message, { errorKey: tagged.errorKey })
    }
    response.status(tagged.statusCode).json({ error: tagged.message, errorKey: tagged.errorKey })
    return
  }

  logger.error('An API request failed.')
  captureException(new Error('An API request failed.'), {
    tags: { source: 'fastify' },
    request: { method: request.method, url: request.path },
  })
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.status(500).send('{"error":"Internal Server Error"}')
}
