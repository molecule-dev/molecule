/**
 * Express middleware factory for rate limiting.
 *
 * Creates a middleware that consumes rate-limit tokens per incoming request
 * and returns HTTP 429 when the limit is exceeded.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'

import { getProvider, hasProvider, reserveBuckets } from './provider.js'
import type { RateLimitBucket, RateLimitOptions, RateLimitResult } from './types.js'

/** Bonded logger (falls back to console) for surfacing refund failures. */
const logger = getLogger()

/** Express-compatible request object (minimal shape). */
export interface RateLimitRequest {
  ip?: string
  method?: string
  path?: string
  url?: string
  body?: unknown
}

/** Express-compatible response object (minimal shape). */
export interface RateLimitResponse {
  status(code: number): RateLimitResponse
  json(body: unknown): RateLimitResponse
  set(field: string, value: string): RateLimitResponse
  /** Final HTTP status code, read after the response completes. */
  statusCode: number
  /** Registers a listener (used for the `'finish'` event) to observe completion. */
  on(event: string, listener: () => void): RateLimitResponse
  locals?: Record<string, unknown>
}

/** Express-compatible next function. */
type NextFunction = (err?: unknown) => void

/** Express-compatible request handler. */
export type RequestHandler = (
  req: RateLimitRequest,
  res: RateLimitResponse,
  next: NextFunction,
) => void | Promise<void>

/**
 * Context passed to {@link RateLimitMiddlewareOptions.buildError} when a
 * request is denied with HTTP 429.
 */
export interface RateLimitErrorContext {
  /** Seconds until the client should retry. */
  retryAfter: number

  /** Collected provider results for the request's bucket(s). */
  results: RateLimitResult[]
}

/**
 * Options for {@link createRateLimitMiddleware}.
 */
export interface RateLimitMiddlewareOptions extends Partial<RateLimitOptions> {
  /**
   * Custom rate-limit key extractor (e.g. authenticated user ID or submitted
   * email). Returning `null` or `undefined` skips rate limiting for that
   * request. Defaults to `req.ip ?? 'unknown'`.
   */
  key?: (req: RateLimitRequest, res: RateLimitResponse) => string | null | undefined

  /**
   * Multi-bucket resolver for routes that need several coordinated limits at
   * once (for example both client IP and attempted account identifier). When
   * set, all returned buckets are reserved atomically via {@link reserveBuckets}
   * (if any bucket rejects, sibling tokens are refunded immediately).
   */
  buckets?: (req: RateLimitRequest, res: RateLimitResponse) => readonly RateLimitBucket[]

  /**
   * Optional custom HTTP 429 response body builder. Defaults to
   * `{ error: t('rateLimit.error.tooManyRequests') }`.
   */
  buildError?: (ctx: RateLimitErrorContext) => unknown

  /**
   * When `true`, skips limiting if no provider is bonded or logs provider
   * errors and continues instead of rejecting. Defaults to `false`.
   */
  failOpen?: boolean
}

/**
 * Creates an Express middleware that enforces rate limiting.
 *
 * When the rate limit is exceeded, responds with HTTP 429 and sets standard
 * rate-limit headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`,
 * `Retry-After`).
 *
 * Supports single-key limiting (`keyPrefix` + `req.ip` or custom `key(req, res)`)
 * as well as atomic multi-bucket limiting (`buckets(req, res)`).
 *
 * If `options.skipFailedRequests` or `options.skipSuccessfulRequests` is set, the
 * token(s) consumed for an allowed request are refunded once the response
 * completes and its final status matches — failed is `statusCode >= 400`,
 * successful is `< 400` — so those requests are not counted against the limit.
 *
 * @param options - Optional rate limit configuration for this middleware instance.
 * @returns An Express request handler.
 *
 * @example
 * ```typescript
 * import express from 'express'
 * import { createRateLimitMiddleware } from '@molecule/api-rate-limit'
 *
 * const app = express()
 * app.use(createRateLimitMiddleware({ windowMs: 60_000, max: 100 }))
 * ```
 */
export const createRateLimitMiddleware = (options?: RateLimitMiddlewareOptions): RequestHandler => {
  const hasLimitOverrides = options?.windowMs !== undefined || options?.max !== undefined
  const consumeOptions = hasLimitOverrides
    ? {
        ...(options?.windowMs !== undefined ? { windowMs: options.windowMs } : {}),
        ...(options?.max !== undefined ? { max: options.max } : {}),
      }
    : undefined
  const keyPrefix = options?.keyPrefix ?? ''
  const skipFailed = options?.skipFailedRequests ?? false
  const skipSuccessful = options?.skipSuccessfulRequests ?? false
  const failOpen = options?.failOpen ?? false
  const buildError = options?.buildError

  const sendRejected = (
    res: RateLimitResponse,
    retryAfter: number,
    results: RateLimitResult[],
  ): void => {
    res.set('Retry-After', String(retryAfter))
    const body = buildError
      ? buildError({ retryAfter, results })
      : {
          error: t('rateLimit.error.tooManyRequests', undefined, {
            defaultValue: 'Too many requests. Please try again later.',
          }),
        }
    res.status(429).json(body)
  }

  return async (
    req: RateLimitRequest,
    res: RateLimitResponse,
    next: NextFunction,
  ): Promise<void> => {
    if (options?.buckets) {
      const resolved = options.buckets(req, res)
      if (resolved.length === 0) {
        next()
        return
      }
      const prefixed = resolved.map((bucket) => ({
        ...bucket,
        key: `${keyPrefix}${bucket.key}`,
        ...(bucket.windowMs === undefined && options.windowMs !== undefined
          ? { windowMs: options.windowMs }
          : {}),
        ...(bucket.max === undefined && options.max !== undefined ? { max: options.max } : {}),
      }))
      const reservation = await reserveBuckets(prefixed, { failOpen })
      const representative =
        reservation.results.find((r) => !r.allowed) ??
        reservation.results.reduce<RateLimitResult | undefined>(
          (min, cur) => (!min || cur.remaining < min.remaining ? cur : min),
          undefined,
        )
      if (representative) {
        res.set('RateLimit-Limit', String(representative.total))
        res.set('RateLimit-Remaining', String(representative.remaining))
        res.set('RateLimit-Reset', String(Math.ceil(representative.resetAt.getTime() / 1000)))
      }
      if (!reservation.allowed) {
        sendRejected(res, reservation.retryAfter, reservation.results)
        return
      }
      if (skipFailed || skipSuccessful) {
        res.on('finish', () => {
          const failed = res.statusCode >= 400
          const shouldSkip = (failed && skipFailed) || (!failed && skipSuccessful)
          if (!shouldSkip) return
          void reservation.release()
        })
      }
      next()
      return
    }

    const rawKey = options?.key ? options.key(req, res) : (req.ip ?? 'unknown')
    if (rawKey === null || rawKey === undefined) {
      next()
      return
    }

    if (failOpen && !hasProvider()) {
      next()
      return
    }

    const provider = getProvider()
    const key = `${keyPrefix}${rawKey}`
    let result: RateLimitResult
    try {
      result = consumeOptions
        ? await provider.consume(key, 1, consumeOptions)
        : await provider.consume(key)
    } catch (error) {
      if (failOpen) {
        logger.warn('[api-rate-limit] provider error in middleware (failing open)', { key, error })
        next()
        return
      }
      throw error
    }

    res.set('RateLimit-Limit', String(result.total))
    res.set('RateLimit-Remaining', String(result.remaining))
    res.set('RateLimit-Reset', String(Math.ceil(result.resetAt.getTime() / 1000)))

    if (!result.allowed) {
      sendRejected(res, result.retryAfter ?? 1, [result])
      return
    }

    if (skipFailed || skipSuccessful) {
      // The final status is only known after the handler responds, so roll the
      // just-consumed token back once the response completes if it matches a
      // skip flag. Consuming up front (rather than deferring) preserves the
      // provider's atomicity guarantee under concurrency.
      res.on('finish', () => {
        const failed = res.statusCode >= 400
        const shouldSkip = (failed && skipFailed) || (!failed && skipSuccessful)
        if (!shouldSkip) {
          return
        }
        provider.refund(key).catch((error: unknown) => {
          logger.warn(
            '[api-rate-limit] failed to refund a skipped request; its token stays counted',
            { error },
          )
        })
      })
    }

    next()
  }
}
