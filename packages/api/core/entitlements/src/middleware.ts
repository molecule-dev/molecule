/**
 * Express middleware factories for tier-based entitlements.
 *
 * `requireCategory` and `requireCategoryAtLeast` gate endpoints by the user's
 * tier category. `enforceLimit` checks a quantitative limit before allowing
 * the request to proceed (e.g. "max 10 projects per user").
 *
 * Tier-aware windowed rate limiting (e.g. "60 requests per minute on free,
 * 300 on pro") is intentionally not handled here — wire one
 * `@molecule/api-rate-limit` middleware per tier and dispatch on category,
 * or use the bonded rate-limit provider directly.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'

import { getCachedPlanKey } from './cache.js'
import { buildLimitError } from './error.js'
import { getProvider } from './provider.js'
import type { LimitErrorPayload, LimitType, Tier } from './types.js'

/**
 * The middleware accepts any request object. It reads authentication from
 * `res.locals.session.userId` and passes the request through to `getCurrent`.
 */
type Request = object

/** Minimal response shape — Express's `Response` is assignable to this. */
interface Response {
  status(code: number): Response
  json(body: unknown): Response
  set(field: string, value: string): Response
  statusCode?: number
  once?: (event: string, listener: () => void) => unknown
  locals: { session?: { userId?: string } } & Record<string, unknown>
}

/** Express-compatible next function. */
type NextFunction = (err?: unknown) => void

/** Express-compatible request handler. */
export type RequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => void | Promise<void>

/**
 * Resolves the effective tier for the user attached to the request via
 * `res.locals.session.userId`. Falls back to the registry's default tier
 * when no user is on the request, when the user record cannot be found, or
 * when the stored plan has expired.
 *
 * @param res - The response object whose `locals.session.userId` identifies the user.
 * @returns The user's effective tier.
 */
export const getEffectiveTier = async <TLimits = unknown>(
  res: Response,
): Promise<Tier<TLimits>> => {
  const registry = getProvider<TLimits>()
  const userId = res.locals?.session?.userId
  if (!userId) return registry.getDefaultTier()

  const planKey = await getCachedPlanKey(userId)
  return registry.findTier(planKey)
}

/**
 * Builds a 401 response payload for unauthenticated requests.
 *
 * @returns An error envelope shaped like `LimitErrorPayload` for client uniformity.
 */
const buildUnauthorizedPayload = (): { error: string } => ({
  error: t('entitlements.error.unauthenticated', undefined, {
    defaultValue: 'Authentication required.',
  }),
})

/**
 * Creates middleware that allows the request only when the user's tier
 * category is one of the listed values. Responds 401 if the request is
 * unauthenticated, 403 with a `LimitErrorPayload`-shaped body if the user's
 * tier is not in the list.
 *
 * @param allowedCategories - The tier categories that are permitted (e.g. `['pro', 'team']`).
 * @returns An Express request handler.
 */
export const requireCategory = <TLimits = unknown>(
  ...allowedCategories: string[]
): RequestHandler => {
  return async (_req, res, next) => {
    const userId = res.locals?.session?.userId
    if (!userId) {
      res.status(401).json(buildUnauthorizedPayload())
      return
    }

    const tier = await getEffectiveTier<TLimits>(res)
    if (!allowedCategories.includes(tier.category)) {
      const payload = buildLimitError<TLimits>({
        limitType: 'category',
        category: tier.category,
        currentLimit: 0,
      })
      res.status(403).json(payload)
      return
    }

    next()
  }
}

/**
 * Creates middleware that allows the request only when the user's tier
 * rank is at least as high as the named category. Useful for "pro and above"
 * style gates without listing every category individually.
 *
 * Apps must include all gated categories in `categoryOrder` when calling
 * `defineTiers(...)`; categories absent from the order produce `null` ranks
 * and therefore fail the check.
 *
 * @param minCategory - The minimum acceptable category.
 * @returns An Express request handler.
 */
export const requireCategoryAtLeast = <TLimits = unknown>(minCategory: string): RequestHandler => {
  return async (_req, res, next) => {
    const userId = res.locals?.session?.userId
    if (!userId) {
      res.status(401).json(buildUnauthorizedPayload())
      return
    }

    const registry = getProvider<TLimits>()
    const minRank = registry.getCategoryRank(minCategory)

    const tier = await getEffectiveTier<TLimits>(res)
    const userRank = registry.getCategoryRank(tier.category)

    if (minRank == null || userRank == null || userRank < minRank) {
      const payload = buildLimitError<TLimits>({
        limitType: 'categoryAtLeast',
        category: tier.category,
        currentLimit: userRank ?? 0,
      })
      res.status(403).json(payload)
      return
    }

    next()
  }
}

/** Outcome returned by {@link EnforceLimitOptions.reserve}. */
export interface ReserveLimitResult {
  /** Whether a unit of capacity was reserved and the request may proceed. */
  allowed: boolean
  /** Optional current usage observed during the atomic check. */
  current?: number
  /** Optional Retry-After seconds to attach when denied. */
  retryAfter?: number
  /**
   * Optional rollback callback invoked automatically if the route responds
   * with HTTP status `>= 400`, releasing the reserved unit so failed requests
   * do not consume quota.
   */
  release?: () => void | Promise<void>
}

/** Context passed to {@link EnforceLimitOptions.buildError}. */
export interface EnforceLimitErrorContext<TLimits = unknown> {
  /** Stable identifier for the limit. */
  limitType: LimitType
  /** The user's numeric limit on their current tier. */
  limit: number
  /** Current usage count, when available. */
  current?: number
  /** The user's resolved tier. */
  tier: Tier<TLimits>
  /** Default structured `LimitErrorPayload` built by `@molecule/api-entitlements`. */
  defaultPayload: LimitErrorPayload
  /** The incoming request. */
  req: Request
}

/** Options for the `enforceLimit` middleware. */
export interface EnforceLimitOptions<TLimits = unknown> {
  /** Stable identifier for the limit (used in error payloads, telemetry). */
  limitType: LimitType

  /**
   * Pulls the numeric cap out of the user's tier `limits` object.
   *
   * @param limits - The tier-specific limits.
   * @returns The numeric cap to enforce.
   */
  getLimit: (limits: TLimits) => number

  /**
   * Computes the user's current usage. Receives the userId resolved from the
   * session and the request object so apps can scope by additional fields
   * (e.g. organization, project) when needed. Required unless `reserve` is
   * provided.
   *
   * @param userId - The authenticated user ID.
   * @param req - The incoming request, in case scoping needs query/body data.
   * @returns The current usage count.
   */
  getCurrent?: (userId: string, req: Request) => Promise<number> | number

  /**
   * Atomic check-and-reserve callback for hard limits (e.g. daily send quotas,
   * storage bytes, credits). When provided, replaces `getCurrent`: the callback
   * atomically increments/reserves quota and returns `{ allowed, release? }`.
   * If `allowed` is `true` and `release` is returned, the middleware hooks
   * `res.once('finish')` and automatically invokes `release()` whenever the
   * downstream handler answers with status `>= 400`.
   *
   * @param userId - The authenticated user ID.
   * @param limit - The resolved numeric cap from `getLimit(tier.limits)`.
   * @param req - The incoming request.
   * @param tier - The resolved tier.
   * @returns Reservation outcome.
   */
  reserve?: (
    userId: string,
    limit: number,
    req: Request,
    tier: Tier<TLimits>,
  ) => Promise<ReserveLimitResult> | ReserveLimitResult

  /**
   * Optional override for the response status. Defaults to 403; some apps
   * prefer 429 for usage-style limits.
   */
  status?: number

  /**
   * Optional custom error message overriding `defaultPayload.error` when the
   * limit is exceeded (ignored if `buildError` is supplied).
   */
  message?: string

  /**
   * Optional custom error body builder when the limit is exceeded. Receives
   * the default `LimitErrorPayload` so callers can extend or replace the body.
   */
  buildError?: (context: EnforceLimitErrorContext<TLimits>) => unknown
}

/**
 * Creates middleware that allows the request only when the user is below
 * their tier limit for the given resource. The user's tier `limits` object
 * supplies the cap, and either `getCurrent` counts current usage or `reserve`
 * atomically reserves a unit (releasing automatically if the route responds
 * `>= 400`).
 *
 * @param options - The limit type, limit accessor, and usage/reservation accessor.
 * @returns An Express request handler.
 *
 * @example
 * ```typescript
 * router.post('/posts',
 *   enforceLimit<BlogLimits>({
 *     limitType: 'maxPosts',
 *     getLimit: (limits) => limits.maxPosts,
 *     getCurrent: (userId) => count('posts', [{ field: 'userId', operator: '=', value: userId }]),
 *   }),
 *   handlers.createPost,
 * )
 * ```
 */
export const enforceLimit = <TLimits = unknown>(
  options: EnforceLimitOptions<TLimits>,
): RequestHandler => {
  const { limitType, getLimit, getCurrent, reserve, status = 403, message, buildError } = options

  return async (req, res, next) => {
    const userId = res.locals?.session?.userId
    if (!userId) {
      res.status(401).json(buildUnauthorizedPayload())
      return
    }

    const tier = await getEffectiveTier<TLimits>(res)
    const limit = getLimit(tier.limits)

    let allowed: boolean
    let current: number | undefined
    let retryAfter: number | undefined
    let release: (() => void | Promise<void>) | undefined

    if (reserve) {
      const outcome = await reserve(userId, limit, req, tier)
      allowed = outcome.allowed
      current = outcome.current
      retryAfter = outcome.retryAfter
      release = outcome.release
    } else if (getCurrent) {
      current = await getCurrent(userId, req)
      allowed = current < limit
    } else {
      throw new Error(
        '@molecule/api-entitlements: enforceLimit() requires either `getCurrent` or `reserve`.',
      )
    }

    if (!allowed) {
      const defaultPayload: LimitErrorPayload = buildLimitError<TLimits>({
        limitType,
        category: tier.category,
        currentLimit: limit,
        resolveUpgradedLimit: getLimit,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      })
      if (message !== undefined) {
        defaultPayload.error = message
      }
      if (retryAfter !== undefined) {
        res.set('Retry-After', String(retryAfter))
      }
      const body = buildError
        ? buildError({ limitType, limit, current, tier, defaultPayload, req })
        : defaultPayload
      res.status(status).json(body)
      return
    }

    if (release) {
      let released = false
      const runRelease = (): void => {
        if (released) return
        released = true
        void Promise.resolve(release()).catch((_error) => {
          // Best-effort release on failed downstream response.
        })
      }
      res.locals.entitlementRelease = runRelease
      res.once?.('finish', () => {
        if (typeof res.statusCode === 'number' && res.statusCode >= 400) {
          runRelease()
        }
      })
    }

    next()
  }
}
