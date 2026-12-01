import { get, getLogger } from '@molecule/api-bond'

import type { MoleculeRequestHandler, MoleculeResponse } from './http-types.js'
import { sendError } from './route-helpers.js'

/** The part of the rate-limit bond contract needed by resource middleware. */
interface RateLimitConsumer {
  consume(key: string): Promise<{
    allowed: boolean
    total: number
    remaining: number
    resetAt: Date
    retryAfter?: number
  }>
}

/**
 * Throttles a resource route using the configured rate-limit bond. Buckets are
 * isolated by route scope. Use the framework's client IP for public or
 * credential-check routes and a server-authenticated actor when available.
 *
 * A deployment without a bonded limiter, or with an unavailable limiter,
 * continues to serve the route and logs why throttling could not be applied.
 * @param scope - Fixed scope for the route, such as `share:resolve`.
 * @param actor - Optional extractor for a server-authenticated actor ID.
 * @returns Middleware that responds with 429 for an exhausted bucket.
 */
export function rateLimitResourceRoute(
  scope: string,
  actor?: (res: MoleculeResponse) => string | null,
): MoleculeRequestHandler {
  let warnedMissingProvider = false

  return async (req, res, next) => {
    const limiter = get<RateLimitConsumer>('rate-limit')
    if (!limiter) {
      if (!warnedMissingProvider) {
        getLogger().warn('Rate-limit provider is unavailable for resource route', { scope })
        warnedMissingProvider = true
      }
      return next()
    }

    const actorId = actor?.(res)
    const client = actorId ? `actor:${actorId}` : `ip:${req.ip || 'unknown'}`
    let result: Awaited<ReturnType<RateLimitConsumer['consume']>>
    try {
      result = await limiter.consume(`resource:${scope}:${client}`)
    } catch (error) {
      getLogger().error('Rate limit could not be checked for resource route', { scope, error })
      return next()
    }

    res.setHeader('RateLimit-Limit', String(result.total))
    res.setHeader('RateLimit-Remaining', String(result.remaining))
    res.setHeader('RateLimit-Reset', String(Math.ceil(result.resetAt.getTime() / 1000)))
    if (result.allowed) return next()

    res.setHeader('Retry-After', String(result.retryAfter ?? 1))
    sendError(
      res,
      429,
      'rateLimit.error.tooManyRequests',
      'Too many requests. Please try again later.',
    )
  }
}
