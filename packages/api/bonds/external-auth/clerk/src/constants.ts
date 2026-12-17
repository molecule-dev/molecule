/**
 * Constants of the Clerk external-auth bond.
 *
 * @module
 */

/**
 * Clerk's Backend API base URL, version path included. Override it with `CLERK_BASE_URL` or
 * `configureClerk({ baseUrl })`.
 */
export const CLERK_DEFAULT_BASE_URL = 'https://api.clerk.com/v1'

/**
 * How long a fetched JWKS is trusted before it is fetched again, in milliseconds: 5 minutes, the
 * bound Clerk's own SDKs use, so a signing key Clerk revoked stops verifying within that time.
 */
export const CLERK_JWKS_CACHE_TTL_MS = 5 * 60 * 1000

/**
 * The shortest gap, in milliseconds, between two JWKS fetches caused by a token whose `kid` is not
 * in the cached set. It lets a rotated key be picked up early without letting tokens that name
 * made-up keys turn every request into a JWKS fetch.
 */
export const CLERK_JWKS_REFRESH_COOLDOWN_MS = 30 * 1000

/**
 * The time budget of one HTTP request to Clerk, in milliseconds.
 */
export const CLERK_REQUEST_TIMEOUT_MS = 10 * 1000

/**
 * The clock difference tolerated when checking `exp`, `nbf` and `iat`, in seconds, when
 * `configureClerk({ clockSkewSeconds })` sets none. Clerk's SDKs use the same 5 seconds.
 */
export const CLERK_DEFAULT_CLOCK_SKEW_SECONDS = 5

/**
 * How long a user looked up for `provider.verifyUserToken()` is reused, in milliseconds. One
 * minute is the lifetime of a Clerk session token, so the lookup runs at most once per user per
 * token.
 */
export const CLERK_USER_CACHE_TTL_MS = 60 * 1000
