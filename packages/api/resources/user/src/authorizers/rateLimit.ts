import { isIPv6 } from 'node:net'

import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'
import type * as ApiRateLimit from '@molecule/api-rate-limit'
import type { RateLimitResult } from '@molecule/api-rate-limit'
import type {
  MoleculeRequest,
  MoleculeRequestHandler,
  MoleculeResponse,
} from '@molecule/api-resource'

import { normalizeEmail } from '../utilities/normalizeEmail.js'

const logger = getLogger()

let cachedRateLimitModule: Promise<typeof ApiRateLimit | null> | null = null

/** Load optional `@molecule/api-rate-limit` once when installed. */
async function getOptionalRateLimit(): Promise<typeof ApiRateLimit | null> {
  if (!cachedRateLimitModule) {
    cachedRateLimitModule = import('@molecule/api-rate-limit').catch((_error) => null)
  }
  return cachedRateLimitModule
}

/** Default sliding window for auth endpoints: 15 minutes. */
const DEFAULT_WINDOW_MS = 15 * 60_000

/** Default per-account max attempts per window — a deliberately low ceiling. */
const DEFAULT_MAX = 10

/**
 * Default per-IP max attempts per window. Deliberately more generous than the
 * per-account ceiling so a shared-NAT / office / mobile-carrier IP isn't locked
 * out by many distinct legitimate users — the tight per-account bucket is the
 * real anti-brute-force gate. Still bounds raw flooding and password-spray from
 * a single source.
 */
const DEFAULT_IP_MAX = 60

/**
 * Configuration for {@link rateLimit}.
 */
export interface RateLimitAuthOptions {
  /**
   * Key namespace so each protected surface gets an isolated bucket
   * (e.g. `'login'`, `'forgot-password'`, `'2fa'`). Buckets never collide
   * across scopes.
   */
  scope: string

  /** Sliding window in milliseconds (default: 15 minutes). */
  windowMs?: number

  /**
   * Maximum attempts per window for the per-account bucket before a 429
   * (default: 10). This is the tight brute-force gate; a legitimate user makes
   * only a handful of attempts, so it never trips for them.
   */
  max?: number

  /**
   * Maximum attempts per window for the per-IP bucket (default: 60). Kept
   * higher than {@link RateLimitAuthOptions.max} so shared public IPs aren't
   * locked out; primarily catches single-source flooding and password-spray
   * across many accounts, and is the only guard when no account is resolvable
   * (e.g. an OAuth login carrying no email).
   */
  ipMax?: number

  /**
   * Optional extractors for an account identifier (submitted email/username,
   * the target user id, etc.). When one resolves, the request is ALSO bucketed
   * per account — so a distributed attack against a single account is throttled
   * even when the source IP rotates, and the second factor is temp-locked after
   * `max` consecutive misses regardless of IP. Each extractor is tried; every
   * value that resolves contributes a bucket.
   */
  accountFrom?: ReadonlyArray<(req: MoleculeRequest, res?: MoleculeResponse) => string | undefined>
}

/**
 * Normalizes an IPv6 address to its `/64` prefix (stripping IPv4-mapped `::ffff:`
 * back to its IPv4 address) so a single host cycling interface IDs within a
 * residential `/64` cannot bypass IP-keyed rate limits.
 *
 * @param ip - Raw client IP string.
 * @returns Normalized IP bucket key.
 */
const normalizeIpKey = (ip: string): string => {
  const clean = ip.replace(/%.*$/, '').toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean)
  if (mapped) return mapped[1]
  if (!isIPv6(clean)) return clean
  // Expand `::` into explicit 16-bit groups and keep the first 4 groups (/64).
  const [headPart, tailPart] = clean.split('::')
  const head = headPart ? headPart.split(':') : []
  const tail = tailPart !== undefined ? (tailPart ? tailPart.split(':') : []) : []
  // Handle trailing IPv4 dotted-quad (e.g., `64:ff9b::192.0.2.1`)
  const expandV4 = (parts: string[]): string[] => {
    const last = parts[parts.length - 1]
    if (last && last.includes('.')) {
      const octets = last.split('.').map((n) => Number(n))
      if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const hi = ((octets[0] << 8) | octets[1]).toString(16)
        const lo = ((octets[2] << 8) | octets[3]).toString(16)
        return [...parts.slice(0, -1), hi, lo]
      }
    }
    return parts
  }
  const left = expandV4(head)
  const right = expandV4(tail)
  const missing = tailPart !== undefined ? Math.max(0, 8 - left.length - right.length) : 0
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
  return `${groups.join(':')}::/64`
}

/**
 * Resolves the client IP for rate-limit bucketing. Prefers the
 * framework-populated `req.ip` (Express honors `trust proxy`, so it is not
 * client-spoofable) and falls back to `'unknown'` so a missing IP still shares
 * a single throttled bucket rather than bypassing the limit.
 *
 * @param req - The incoming request.
 * @returns A stable IP key.
 */
const resolveIp = (req: MoleculeRequest): string => {
  return req.ip ? normalizeIpKey(req.ip) : 'unknown'
}

/**
 * Creates an authorizer middleware that brute-force-protects an auth endpoint.
 *
 * Consumes a rate-limit token per request, keyed by client IP and — where
 * resolvable — by account identifier, returning HTTP 429 once the low ceiling
 * is exceeded. This closes the unthrottled-auth default that left passwords and
 * the 6-digit TOTP second factor brute-forceable on `mlcl`-generated apps.
 *
 * Availability is preserved over absolute enforcement: if no rate-limit
 * provider is bonded (an app deliberately removed it) or the limiter itself
 * errors, the request is allowed through (with a logged warning/error) so a
 * limiter outage never locks out every legitimate login. Generated apps wire
 * the default in-memory provider via the registry's `alwaysInclude`/
 * `defaultProvider`, so the throttle is active out of the box.
 *
 * @param options - Scope, window, ceiling, and optional account-key extractors.
 * @returns A `MoleculeRequestHandler` to place ahead of the protected handler.
 */
export const rateLimit = (options: RateLimitAuthOptions): MoleculeRequestHandler => {
  const { scope } = options
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const max = options.max ?? DEFAULT_MAX
  const ipMax = options.ipMax ?? Math.max(DEFAULT_IP_MAX, max)
  const accountFrom = options.accountFrom ?? []

  return async (req, res, next) => {
    const rateLimitMod = await getOptionalRateLimit()
    if (!rateLimitMod || !rateLimitMod.hasProvider()) {
      logger.warn(
        `Rate-limit provider not bonded; auth endpoint "${scope}" is running unthrottled. ` +
          'Wire @molecule/api-rate-limit-memory (or -redis) to enable brute-force protection.',
      )
      return next()
    }

    try {
      // Each bucket carries its own ceiling: the per-IP bucket is generous (so
      // shared public IPs aren't locked out) while each per-account bucket is
      // tight (the real brute-force gate). Per-call options keep auth ceilings
      // isolated without mutating the provider's global config for other routes.
      const buckets: ReadonlyArray<{ key: string; max: number }> = [
        { key: `auth:${scope}:ip:${resolveIp(req)}`, max: ipMax },
        ...[
          ...new Set(accountFrom.map((extract) => extract(req, res)).filter(Boolean) as string[]),
        ].map((value) => ({ key: `auth:${scope}:acct:${value.toLowerCase()}`, max })),
      ]

      let tightest: RateLimitResult | undefined
      let limited: RateLimitResult | undefined
      for (const bucket of buckets) {
        const result = await rateLimitMod.consume(bucket.key, 1, { windowMs, max: bucket.max })
        if (!tightest || result.remaining < tightest.remaining) {
          tightest = result
        }
        if (!result.allowed && (!limited || (result.retryAfter ?? 0) > (limited.retryAfter ?? 0))) {
          limited = result
        }
      }

      if (tightest) {
        res.setHeader('RateLimit-Limit', String(tightest.total))
        res.setHeader('RateLimit-Remaining', String(tightest.remaining))
        res.setHeader('RateLimit-Reset', String(Math.ceil(tightest.resetAt.getTime() / 1000)))
      }

      if (limited) {
        res.setHeader('Retry-After', String(limited.retryAfter ?? 1))
        res.status(429).json({
          error: t('user.error.tooManyRequests', undefined, {
            defaultValue: 'Too many attempts. Please wait and try again.',
          }),
          errorKey: 'user.error.tooManyRequests',
        })
        return
      }
    } catch (error) {
      // A rate-limit infrastructure failure (e.g. Redis down) must never lock
      // out legitimate users: log and let the request through. The handler
      // still enforces credentials/authorization.
      logger.error(`Rate-limit check failed for auth endpoint "${scope}"`, { error })
      return next()
    }

    return next()
  }
}

/**
 * Account-identifier extractor for the login endpoint: the submitted username
 * or email. Bucketing on this temp-locks a single targeted account after `max`
 * failed attempts even across rotating IPs (which also covers TOTP-via-login
 * brute force, since the login handler verifies the second factor).
 *
 * @param req - The incoming request.
 * @returns The submitted username or email (if present).
 */
export const loginAccountKey = (req: MoleculeRequest): string | undefined => {
  const body = (req.body ?? {}) as { username?: unknown; email?: unknown }
  const username = typeof body.username === 'string' ? body.username.trim() : undefined
  const email = typeof body.email === 'string' ? normalizeEmail(body.email) : undefined
  return username || email
}

/**
 * Account-identifier extractor for the forgot-password endpoint: the submitted
 * email.
 *
 * @param req - The incoming request.
 * @returns The submitted email (if present).
 */
export const emailAccountKey = (req: MoleculeRequest): string | undefined => {
  const body = (req.body ?? {}) as { email?: unknown }
  return typeof body.email === 'string' ? normalizeEmail(body.email) : undefined
}

/**
 * Account-identifier extractor for the verify-two-factor endpoint: the target
 * user id in the route params. Temp-locks the second factor per account after
 * `max` consecutive misses.
 *
 * @param req - The incoming request.
 * @returns The target user id (if present).
 */
export const paramIdAccountKey = (req: MoleculeRequest): string | undefined => {
  const id = req.params?.id
  return typeof id === 'string' ? id : undefined
}

/**
 * Account-identifier extractor reading the authenticated session's `userId`
 * from `res.locals.session`. Covers self-scoped routes without an `:id` param
 * (e.g. `/account/two-factor/*`, `/account/phone/*`, `/billing/*`).
 *
 * @param _req - The incoming request.
 * @param res - The response carrying the verified session.
 * @returns The authenticated user id (if present).
 */
export const sessionUserAccountKey = (
  _req: MoleculeRequest,
  res?: MoleculeResponse,
): string | undefined => {
  const userId = (res?.locals?.session as { userId?: unknown } | undefined)?.userId
  return typeof userId === 'string' && userId.length > 0 ? userId : undefined
}

const limitPublicAuth = rateLimit({
  scope: 'auth',
  accountFrom: [loginAccountKey, emailAccountKey],
})
const limitCredentialChange = rateLimit({
  scope: 'credential-change',
  accountFrom: [paramIdAccountKey, sessionUserAccountKey],
})

/**
 * Limits public auth attempts by submitted identity and authenticated
 * credential/security changes by the authenticated account (whether the route
 * carries an `:id` parameter or is self-scoped without one). Mount after
 * `auth` / `authSelf` on credential-change routes.
 * @param req - Incoming request.
 * @param res - Response carrying the established session.
 * @param next - Continuation for requests under the limit.
 * @returns The selected limiter's result.
 */
export const rateLimitAuth: MoleculeRequestHandler = (req, res, next) => {
  const id = paramIdAccountKey(req)
  const sessionUserId = sessionUserAccountKey(req, res)
  return sessionUserId && (!id || sessionUserId === id)
    ? limitCredentialChange(req, res, next)
    : limitPublicAuth(req, res, next)
}

/**
 * Shares the password-change limit when a profile update can verify the current
 * password to set or clear an email address. Mount after `authSelf`.
 * @param req - Incoming profile update.
 * @param res - Response carrying the established session.
 * @param next - Continuation for requests under the limit and ordinary profile edits.
 * @returns The selected limiter's result.
 */
export const rateLimitEmailChange: MoleculeRequestHandler = (req, res, next) =>
  req.body?.email === undefined ? next() : limitCredentialChange(req, res, next)

/** Rate limit provider-facing billing operations for the authenticated account. */
export const rateLimitBilling = rateLimit({
  scope: 'billing',
  accountFrom: [paramIdAccountKey, sessionUserAccountKey],
})
