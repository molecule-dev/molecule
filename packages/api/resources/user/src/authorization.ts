/**
 * JWT session authorization for user resources.
 *
 * Provides middleware to verify, set, and refresh JWT tokens.
 *
 * @module
 */

// Side-effect import: registers this resource's secret definitions so the
// runtime registry is populated even when authorization.js is imported directly
// (not through the package barrel).
import { randomUUID } from 'node:crypto'

import './secrets.js'

import { get, getLogger } from '@molecule/api-bond'
import { get as getConfig } from '@molecule/api-config'
import { decode, sign, signSync, verify as jwtVerify } from '@molecule/api-jwt/session.js'
import type {
  MoleculeRequest,
  MoleculeRequestHandler,
  MoleculeResponse,
} from '@molecule/api-resource'

import type { Session } from './schema.js'

const logger = getLogger()

const getJwtRefreshTime = (): number => {
  try {
    return Number(getConfig('JWT_REFRESH_TIME', '30d')) || 1000 * 60 * 30 // 30 minutes
  } catch (_error) {
    // Config read is optional — fall back to the hard-coded default safely.
    return 1000 * 60 * 30 // 30 minutes default
  }
}

const isProduction = (): boolean => {
  try {
    return getConfig('NODE_ENV') === 'production'
  } catch (_error) {
    // Config read is optional — treat an unreadable env as non-production so
    // we never accidentally emit `__Host-` cookies on an insecure (non-HTTPS)
    // origin where the browser would silently reject them.
    return false
  }
}

/**
 * Resolve the actual cookie name for an auth cookie.
 *
 * In production the auth-bearing cookies get the `__Host-` prefix. Browsers
 * reject any `__Host-`-prefixed cookie that carries a `Domain` attribute (and
 * require `Secure` + `Path=/`), so a sibling subdomain (e.g. a tenant preview
 * at `<token>.preview.molecule.dev`) can no longer create a colliding
 * `.molecule.dev`-scoped duplicate that shadows the platform's real session
 * cookie — closing the cross-tenant cookie-tossing / session-fixation hole.
 *
 * In dev/test the cookies are not `Secure` (plain HTTP origins), so a
 * `__Host-` cookie would be rejected by the browser; use the plain name there.
 *
 * Exported so consumers (e.g. molecule-dev's guest-session / OAuth-state code)
 * set and read the exact same name the platform expects.
 *
 * @param base - The base cookie name (e.g. `'token'`, `'sessionId'`).
 * @returns The environment-appropriate cookie name.
 */
export const getAuthCookieName = (base: string): string =>
  isProduction() ? `__Host-${base}` : base

/**
 * Whether this API serves an app embedded in a CROSS-SITE iframe — i.e. the
 * molecule.dev live preview, where the app renders at `127.0.0.1:<port>` inside
 * the `localhost:3000` (prod: `*.preview.molecule.dev` inside `molecule.dev`)
 * IDE. The platform sets `MOL_CROSS_SITE_COOKIES=1` in the sandbox container's
 * env for exactly this case; a normally-deployed or locally-run app (which is a
 * TOP-LEVEL document) never sets it.
 *
 * This is deliberately NOT derived from `NODE_ENV`: the molecule.dev IDE itself
 * and a developer running their generated app locally are BOTH non-production
 * AND top-level, so keying cross-site cookies off `NODE_ENV` wrongly forced
 * `SameSite=None; Partitioned` onto those top-level sessions — which then
 * coexisted with the browser's pre-existing `Lax` cookie of the same name in a
 * SEPARATE jar, sending a duplicate `token` header and breaking auth.
 *
 * @returns `true` only when the app is served cross-site in the preview iframe.
 */
const isCrossSitePreview = (): boolean => {
  try {
    return getConfig('MOL_CROSS_SITE_COOKIES') === '1'
  } catch (_error) {
    // Config read is optional — absence means "not the preview" (top-level).
    return false
  }
}

/**
 * Base cookie attributes shared by EVERY auth cookie this resource sets and
 * clears — the single source of truth so a SET and its matching CLEAR always
 * agree (a mismatched attribute leaves an undeletable cookie) and every auth
 * cookie gets identical behaviour.
 *
 * - **Cross-site preview** (see {@link isCrossSitePreview}) → `{ secure: true,
 *   sameSite: 'none', partitioned: true, path: '/' }`. The molecule.dev live
 *   preview renders the app in a CROSS-SITE iframe; browsers evaluate SameSite
 *   against the TOP-LEVEL site, so a `Lax`/`Strict` cookie is neither stored nor
 *   sent on ANY preview request — the httpOnly session cookie vanishes on every
 *   iframe reload and the user is logged out of their own app. `SameSite=None`
 *   makes it cross-site-sendable (which REQUIRES `Secure` — permitted over http
 *   on the potentially-trustworthy `localhost` / `127.0.0.1` origins), and
 *   `Partitioned` (CHIPS) keeps it working when third-party cookies are blocked
 *   (Brave/Chrome), which `None` alone does not. Applies whether the platform is
 *   dev or prod, because the preview app is cross-site either way.
 * - **Production, top-level** → `{ secure: true, sameSite: 'lax', path: '/' }`.
 *   The correct, CSRF-hardened default; pairs with the `__Host-` prefix (see
 *   {@link getAuthCookieName}). NEVER weaken it.
 * - **Development, top-level** → `{ secure: false, sameSite: 'lax', path: '/' }`.
 *   The original dev posture (plain http, not `Secure`) — used by the molecule.dev
 *   IDE and by a developer running their generated app locally. Both are top-level
 *   documents, so `Lax` is correct and `Secure`/`None`/`Partitioned` would be both
 *   unnecessary and (as above) actively harmful.
 *
 * `httpOnly` and `maxAge` are intentionally omitted: the SET call adds those per
 * cookie, and the CLEAR call spreads these attributes verbatim so the deletion
 * targets the exact same (possibly Partitioned) cookie jar.
 *
 * @returns The environment-appropriate base cookie options.
 */
export const getAuthCookieOptions = (): {
  secure: boolean
  sameSite: 'lax' | 'none'
  partitioned?: boolean
  path: string
} => {
  if (isCrossSitePreview()) {
    return { secure: true, sameSite: 'none', partitioned: true, path: '/' }
  }
  return isProduction()
    ? { secure: true, sameSite: 'lax', path: '/' }
    : { secure: false, sameSite: 'lax', path: '/' }
}

/**
 * Read an auth cookie by its base name. In production the cookie is `__Host-`-
 * prefixed (untossable: browsers reject `__Host-` cookies carrying a Domain), so
 * we read ONLY that name and do NOT fall back to the plain name. [C4-1] Accepting
 * the plain name in production re-opens cookie-tossing session fixation: a tenant
 * on a sibling `*.molecule.dev` preview can write a `.molecule.dev`-scoped plain
 * cookie that a plain-name fallback would honor. The `__Host-`-prefixed name is the
 * only legitimate production cookie; sessions still carrying a plain cookie simply
 * re-authenticate on the deploy that flips the prefix on. In dev there is no prefix,
 * so the (plain) name returned by getAuthCookieName is the real cookie.
 *
 * @param cookies - The request cookies map.
 * @param base - The base cookie name.
 * @returns The cookie value, or `undefined` if absent.
 */
const readAuthCookie = (cookies: Record<string, unknown> | undefined, base: string): unknown => {
  const primary = cookies?.[getAuthCookieName(base)]
  if (isProduction()) return primary
  return primary ?? cookies?.[base]
}

/**
 * The `Authorization` scheme this resource uses when nothing configures another
 * one — the scheme {@link set} writes into the response header.
 */
export const DEFAULT_AUTH_SCHEME = 'Bearer'

/**
 * `res.locals` key carrying the `Authorization` scheme THIS request's mount uses:
 * `'Bearer'` by default, `'Token'` for a Django REST Framework / RealWorld-style
 * API. {@link verifyMiddleware} records it from its `scheme` option (or the app's
 * `AUTH_SCHEME`), and {@link set} reads it so a sign-in response labels its token
 * with the SAME scheme the client will send back. A `set()` call outside a request
 * (a handler invoked directly) falls back to `AUTH_SCHEME`, then to `Bearer`.
 */
export const AUTH_SCHEME_LOCALS_KEY = 'authScheme'

/**
 * `res.locals` key carrying the raw JWT that authenticated THIS request — written
 * ONLY when the request sent it in the `Authorization` header, never when the
 * session came from the httpOnly `token` cookie.
 *
 * That asymmetry is deliberate: echoing a cookie-resolved token into a JSON body
 * would hand JavaScript the exact credential the cookie exists to keep unreadable
 * (an XSS exfiltration path). A header token is already in the client's hands, so
 * `GET /users/me` may return it as `accessToken` to a token-only client that
 * restores its session from that response.
 */
export const AUTH_TOKEN_LOCALS_KEY = 'authToken'

/** RFC 7235 `token` production — the only shape an `Authorization` scheme may take. */
const AUTH_SCHEME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/**
 * Schemes {@link verifyMiddleware} always accepts, whatever the app configures:
 * `Bearer` (the HTTP default) and `Token` (Django REST Framework / the RealWorld
 * spec). The scheme is a label, not a credential — the JWT's signature is what
 * authenticates the request — so accepting the historical pair never weakens auth
 * and keeps a client working when the app starts advertising `Token`.
 */
const BASE_AUTH_SCHEMES = ['bearer', 'token'] as const

/**
 * Validate an `Authorization` scheme name, warning once about a bad value instead
 * of emitting `Authorization: <garbage> <jwt>` (which every client would refuse)
 * or letting a header-injecting value through.
 *
 * @param raw - The candidate scheme (`AUTH_SCHEME` or the mount's `scheme` option).
 * @param source - What supplied it, for the warning text.
 * @returns The scheme when it is a valid RFC 7235 token, else {@link DEFAULT_AUTH_SCHEME}.
 */
const normalizeAuthScheme = (raw: unknown, source: string): string => {
  const scheme = typeof raw === 'string' ? raw.trim() : ''
  if (!scheme) return DEFAULT_AUTH_SCHEME
  if (!AUTH_SCHEME_RE.test(scheme)) {
    logger.warn(
      `${source} is set to ${JSON.stringify(scheme)}, which is not a valid Authorization scheme ` +
        `(one RFC 7235 token, e.g. "Bearer" or "Token"). Falling back to "${DEFAULT_AUTH_SCHEME}".`,
    )
    return DEFAULT_AUTH_SCHEME
  }
  return scheme
}

/** Memo of the last `AUTH_SCHEME` value read, so a bad value warns once, not per request. */
let cachedConfiguredScheme: { raw: string | undefined; scheme: string } | undefined

/**
 * The app's configured `Authorization` scheme: `AUTH_SCHEME` from the environment,
 * defaulting to {@link DEFAULT_AUTH_SCHEME}.
 *
 * Read at call time (not module load) so a process — or a test — that changes the
 * env sees the new value. A session-only app that never sets `AUTH_SCHEME` keeps
 * emitting `Bearer`.
 *
 * @returns A validated scheme name.
 */
export const getConfiguredAuthScheme = (): string => {
  const raw = process.env.AUTH_SCHEME
  if (cachedConfiguredScheme !== undefined && cachedConfiguredScheme.raw === raw) {
    return cachedConfiguredScheme.scheme
  }
  const scheme = normalizeAuthScheme(raw, 'AUTH_SCHEME')
  cachedConfiguredScheme = { raw, scheme }
  return scheme
}

/**
 * The scheme for THIS response: what its mount recorded, else the app's configured
 * scheme, else {@link DEFAULT_AUTH_SCHEME}.
 *
 * @param res - The response object.
 * @returns A validated scheme name.
 */
const resolveAuthScheme = (res: MoleculeResponse): string => {
  const recorded = res.locals?.[AUTH_SCHEME_LOCALS_KEY]
  return typeof recorded === 'string' && AUTH_SCHEME_RE.test(recorded)
    ? recorded
    : getConfiguredAuthScheme()
}

/**
 * Short-TTL positive cache for "device still exists" lookups, to bound the
 * per-request DB cost of server-side session-revocation enforcement.
 *
 * Caching model and its honest revocation guarantee:
 * - Only POSITIVE results (device exists) are cached; a definitive "device not
 *   found" result is NEVER cached, and a found row drops any stale entry. So a
 *   revoked device is rejected as soon as the cache misses or expires.
 * - Revocations performed IN THIS PROCESS (logout, remote device removal,
 *   password change/reset, account deletion — the user-resource handlers that
 *   wipe device rows) are made effective IMMEDIATELY by actively evicting the
 *   cache via {@link invalidateDeviceExistsCache} / {@link invalidateAllDeviceExistsCache}
 *   at the revocation call site. The very next request re-checks the DB and is
 *   rejected — there is no residual window for in-process revocation.
 * - Revocations performed by ANOTHER process (a different API instance in a
 *   multi-instance deployment, or a direct DB delete) cannot evict THIS
 *   process's in-memory cache, so a token whose positive entry was warmed here
 *   within the last `deviceExistsCacheTtlMs` may keep authenticating on THIS
 *   instance for up to that window (≤10s) before the entry expires and the DB
 *   is consulted again. This is the deliberate eventual-consistency tradeoff of
 *   a per-process cache; lower the TTL or back the cache with a shared
 *   pub/sub store to shrink it further.
 */
const deviceExistsCacheTtlMs = 10_000
const deviceExistsCache = new Map<string, number>()

/** The device services whose revocations evict the cache (their `onRevoked`). */
const revocationSubscribed = new WeakSet<object>()

/**
 * Evict a single device's positive entry from the device-exists cache so the
 * next authorization check for that device re-consults the database.
 *
 * Call this from any in-process revocation path that deletes a specific device
 * row (e.g. a logout handler that knows the `deviceId`) so the revocation is
 * effective immediately on this instance rather than after the cache TTL.
 *
 * @param deviceId - The device id whose cached "exists" result should be dropped.
 */
export const invalidateDeviceExistsCache = (deviceId: string): void => {
  deviceExistsCache.delete(deviceId)
}

/**
 * Evict ALL positive entries from the device-exists cache.
 *
 * Call this from in-process bulk revocation paths that delete every device for
 * a user (password change/reset, account deletion, OAuth account-claim) where
 * the affected device ids are not enumerated — the cache is keyed by deviceId,
 * not userId, so a full clear is the correct way to guarantee none of the
 * just-deleted devices keep authenticating on this instance. The normal-path
 * per-request DB-cost reduction is preserved: the cache simply repopulates on
 * subsequent requests; only these rare revocation events pay a brief re-check.
 */
export const invalidateAllDeviceExistsCache = (): void => {
  deviceExistsCache.clear()
}

/**
 * Determine whether a session's device is still active (i.e. has not been
 * revoked by logout, remote device removal, or a password reset). This is the
 * server-side revocation check that makes those controls actually terminate a
 * session instead of leaving the JWT valid until natural expiry.
 *
 * Behaviour:
 * - If no device bond exposing `exists` is wired (e.g. an app that doesn't
 *   track devices), revocation cannot be enforced, so the session is allowed
 *   (backward-compatible — no functionality regression).
 * - If `exists` returns `false`, the device was revoked → reject.
 * - If the lookup throws (transient infra failure), the session is allowed
 *   (best-effort, fail-open on errors only) and the error is logged, so a DB
 *   blip does not log out the entire platform. A genuine revocation returns a
 *   definitive `false`, which is always honoured.
 *
 * @param deviceId - The device id from the verified session.
 * @returns `true` if the session may proceed, `false` if it was revoked.
 */
const isDeviceActive = async (deviceId: string): Promise<boolean> => {
  // The device service's own type (`DeviceService`, @molecule/api-resource-device) has both; a
  // structural one keeps this check working with a device package from before `onRevoked`.
  const deviceService = get<{
    exists?(deviceId: string): Promise<boolean>
    onRevoked?(listener: (deviceId: string | null) => void): () => void
  }>('device')

  // No device-tracking bond, or a bond that predates the `exists` capability —
  // cannot enforce revocation here; do not break auth.
  if (typeof deviceService?.exists !== 'function') {
    return true
  }
  // Hear every revocation from here on (logout, DELETE /devices/:id, a password reset), so the
  // cache below never answers for a device that is gone. The first lookup subscribes, before
  // anything is cached.
  if (typeof deviceService.onRevoked === 'function' && !revocationSubscribed.has(deviceService)) {
    revocationSubscribed.add(deviceService)
    deviceService.onRevoked((revoked) =>
      revoked === null ? invalidateAllDeviceExistsCache() : invalidateDeviceExistsCache(revoked),
    )
  }

  const cachedAt = deviceExistsCache.get(deviceId)
  if (cachedAt !== undefined && Date.now() - cachedAt < deviceExistsCacheTtlMs) {
    return true
  }

  try {
    const exists = await deviceService.exists(deviceId)
    if (exists) {
      deviceExistsCache.set(deviceId, Date.now())
      return true
    }
    // Definitive revocation — drop any stale positive cache entry and reject.
    deviceExistsCache.delete(deviceId)
    return false
  } catch (error) {
    // Best-effort: a transient lookup failure must not log out everyone.
    logger.warn('authorization: device revocation check failed; allowing session', {
      deviceId,
      error,
    })
    return true
  }
}

/**
 * `res.locals` key carrying THIS request's cookie-session policy. {@link verifyMiddleware}
 * writes it from its `allowCookieSession` option; {@link set} reads it. When the value is
 * `false` the request arrived through a mount that authenticates by `Authorization` header
 * only, so `set()` must not hand the client the `token` / `sessionId` / `mol_auth` cookies
 * either: a cookie written here authenticates that same client on its NEXT request (an HTTP
 * test runner's cookie jar, `curl -b`, a browser) through any mount that does accept one,
 * which is how a suite step called "no auth" comes back 200.
 *
 * Exported so a custom auth middleware can declare the same policy for the requests it
 * handles, and so tests can assert the key rather than a string literal.
 */
export const ALLOW_COOKIE_SESSION_LOCALS_KEY = 'allowCookieSession'

/**
 * `res.locals` key carrying HOW this request's session was resolved — `'header'` when
 * the `Authorization` header named the token, `'cookie'` when only the `token` cookie
 * did. {@link verifyMiddleware} writes it alongside `res.locals.session`.
 *
 * A mount with `allowCookieSession: false` reads it to drop a session an EARLIER, laxer
 * mount already resolved out of the cookie (the scaffold mounts `verifyMiddleware` twice,
 * and the first one runs for every `/api` request). A session resolved from the header is
 * never dropped: that client sent its credentials, which is exactly what a token-only API
 * accepts.
 */
export const AUTH_SESSION_SOURCE_LOCALS_KEY = 'authSessionSource'

/** How {@link verifyMiddleware} resolved a request's session. See {@link AUTH_SESSION_SOURCE_LOCALS_KEY}. */
export type AuthSessionSource = 'header' | 'cookie'

/**
 * Whether THIS request may be handed a session cookie by {@link set}.
 *
 * {@link verifyMiddleware} records its `allowCookieSession` option in `res.locals`
 * ({@link ALLOW_COOKIE_SESSION_LOCALS_KEY}); an ABSENT record means the request never
 * passed a mount that declares a policy. In that case the configured scheme applies:
 * Bearer keeps browser sessions; a custom header scheme defaults to header-only auth.
 *
 * @param res - The response object.
 * @returns `true` when the session cookies may be written.
 */
const maySetSessionCookie = (res: MoleculeResponse): boolean =>
  res.locals?.[ALLOW_COOKIE_SESSION_LOCALS_KEY] ??
  resolveAuthScheme(res).toLowerCase() === DEFAULT_AUTH_SCHEME.toLowerCase()

/**
 * Set authorization headers and cookie for a session, and RETURN the signed token.
 *
 * **The sign-in sequence is device → session — one call each, and the device call gives you an ID:**
 *
 * ```ts
 * import type { DeviceService } from '@molecule/api-resource-device'
 *
 * const deviceId = await get<DeviceService>('device')?.createOrUpdate(userId, deviceName)
 * const token = set(req, res, { userId, deviceId })
 * ```
 *
 * `createOrUpdate` RESOLVES TO THE DEVICE ID — the id string, never a row — and to `null` when the
 * row could not be written. `get<DeviceService>('device')` (the type comes from
 * `@molecule/api-resource-device`) is the typed accessor: do NOT hand-type a `get<…>('device')`
 * generic, because a wrong one still compiles and hands you `undefined` for whatever field you
 * invented (`device.id`), which is how a run signed a token no request ever accepted. Read the
 * value the call RETURNS, and check it is there before signing.
 *
 * The token is bound to `session.deviceId`, and `verifyMiddleware` rejects any session whose
 * device row does not exist (that is how signing out revokes a session). So this function REFUSES
 * to mint a token without one: it throws when `session.userId` or `session.deviceId` is missing or
 * is not a non-empty string, naming the field and the call that supplies it, instead of letting the
 * client discover it as a 401 on every later request. Do the device step on every path that signs a
 * user in (register, login, OAuth, password reset), as `handlers/logIn.ts` does: a placeholder
 * (`'unknown'`, `''`, the user's id) yields a token that every later request answers 401.
 *
 * To put a session token in a JSON response BODY — an API whose clients send
 * `Authorization: Token <jwt>` — call this and use its return value; the shipped `logIn` and
 * `create` handlers already return it as `accessToken`. Do NOT sign a
 * second token with another key or algorithm: `verifyMiddleware` verifies with the app's
 * bonded `@molecule/api-jwt` provider, so a self-signed one answers 401 on the very next
 * request. Mount `verifyMiddleware({ allowCookieSession: false, scheme: 'Token' })` in front
 * of the routes that sign users in and the client gets the token in that scheme with no
 * session cookie. (`AUTH_SCHEME=Token` in the app's environment does the same for every
 * mount — the scheme is configuration, not a second auth path.)
 *
 * Always sets the `Authorization` response header — labelled with the request mount's scheme
 * (`Bearer` by default, `Token` for a RealWorld-style API; see {@link AUTH_SCHEME_LOCALS_KEY}
 * and `AUTH_SCHEME`). Writes the session cookies (the httpOnly
 * `token` and `sessionId`, plus the readable `mol_auth` presence hint) UNLESS the request's
 * cookie-session policy is off — see {@link ALLOW_COOKIE_SESSION_LOCALS_KEY}, written by
 * {@link verifyMiddleware}. A token-only API (`allowCookieSession: false`) gets the header
 * and no cookies, so its clients cannot drift into a cookie session.
 *
 * The policy is the MOUNT's, and the mount records it on every request it passes — including
 * the sign-in request itself, which carries no token and therefore resolves no session. So a
 * token-only API writes no cookie from the very first response: mount
 * `verifyMiddleware({ allowCookieSession: false })` in front of the routes that sign users in.
 *
 * @param _req - The request object (unused; reserved for handler signature parity).
 * @param res - The response object.
 * @param session - The session, carrying the `userId` AND the `deviceId` the token is bound to.
 * @returns The signed JWT token string, or null if signing failed.
 * @throws {Error} When `session.userId` or `session.deviceId` is missing, or is not a non-empty
 * string. Such a token verifies and then answers 401 on every request; failing here names the field
 * and the call that supplies it, at sign-in, instead of silently minting a dead session.
 */
export const set = (
  _req: MoleculeRequest,
  res: MoleculeResponse,
  session: Session,
): string | null => {
  const payload = prepareSession(session)
  try {
    return writeSession(res, session, signSync(payload))
  } catch (error) {
    logger.error(error)
    return null
  }
}

/**
 * Signs and writes a session using the active synchronous or asynchronous JWT provider.
 * @param _req - The current request.
 * @param res - The response receiving the credential header and session cookies.
 * @param session - The authenticated user and device.
 * @returns The session token, or null if signing fails.
 */
export async function setAsync(
  _req: MoleculeRequest,
  res: MoleculeResponse,
  session: Session,
): Promise<string | null> {
  const payload = prepareSession(session)
  try {
    return writeSession(res, session, await sign(payload))
  } catch (error) {
    logger.error(error)
    return null
  }
}

/**
 * Validates the session identifiers and removes the previous token's JWT claims.
 * @param session - The authenticated account and device.
 * @returns The claims for a newly issued token.
 */
function prepareSession(session: Session): Omit<Session, 'exp' | 'iat' | 'nbf'> {
  // A token the middleware will not accept is not a session. `verifyMiddleware` (below) exposes a
  // session only when BOTH `userId` and `deviceId` are set, so a token minted without a device id
  // is signed, handed to the client, and then answered 401 on every request — with nothing said at
  // sign-in (X1 flash-m100 spent 53 s and 7 calls, three of them reading this module's compiled
  // `dist`, on exactly that: its own generic made `device.id` `undefined`).
  if (typeof session?.userId !== 'string' || session.userId.length === 0) {
    throw new Error(
      'authorization.set: session.userId is ' +
        JSON.stringify(session?.userId) +
        ' — a session needs the signed-in user’s id, not a placeholder. Call set() with ' +
        '{ userId, deviceId }.',
    )
  }
  if (typeof session?.deviceId !== 'string' || session.deviceId.length === 0) {
    throw new Error(
      'authorization.set: session.deviceId is ' +
        JSON.stringify(session?.deviceId) +
        ' — a token without a device id answers 401 on every request, because verifyMiddleware ' +
        'exposes a session only when its deviceId names an ACTIVE `devices` row. Mint the id ' +
        'first, and use what the call RETURNS: `const deviceId = await ' +
        "get<DeviceService>('device')?.createOrUpdate(userId, deviceName)` (the type is exported " +
        'by @molecule/api-resource-device; createOrUpdate resolves to the device id STRING, or ' +
        'null on failure — never a row, so a hand-typed generic like ' +
        "`get<{ createOrUpdate(): Promise<{ id: string }> }>('device')` gives you `undefined`).",
    )
  }

  // Create a session ID for web browser clients.
  if (!session.id) {
    session.id = randomUUID()
  }

  // Strip JWT-specific claims from the session before re-signing —
  // sign() sets expiresIn which conflicts with an existing exp property.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { exp, iat, nbf, ...sessionPayload } = session as Session & {
    exp?: number
    iat?: number
    nbf?: number
  }
  return sessionPayload
}

/**
 * Writes a signed token to the response header and any enabled session cookies.
 * @param res - The response carrying the request's authentication policy.
 * @param session - The authenticated session that was signed.
 * @param token - Its signed credential.
 * @returns The token, or null if none was signed.
 */
function writeSession(res: MoleculeResponse, session: Session, token: string): string | null {
  if (!token) return null
  // The header is the credential a token-only API's clients read; it is set on
  // every request that mints a token, cookies or not. The scheme is the mount's
  // (`Bearer` by default, `Token` for a RealWorld-style API) so the client can
  // send the token back exactly as it was labelled.
  res.setHeader('Authorization', `${resolveAuthScheme(res)} ${token}`)

  // A request whose cookie policy is OFF gets the header and NOTHING else. The
  // cookie is not a convenience here — it is a second credential the client did
  // not ask for: once written, an HTTP test runner's cookie jar (Hurl, `curl -b`)
  // or a browser sends it on the NEXT request, including one that sends no
  // `Authorization` header, and a suite step called "no auth" answers 200 where
  // its spec says 401. Gated on the mount's own option (see
  // `allowCookieSession`), so a token-only API cannot hand one out at sign-in.
  if (!maySetSessionCookie(res)) {
    return token
  }

  // Set as cookies for web browser clients.
  // In production the names are `__Host-`-prefixed (see getAuthCookieName),
  // which REQUIRES Secure + Path=/ + NO Domain — all satisfied by
  // getAuthCookieOptions() — and makes the cookies unshadowable by a sibling
  // subdomain. In the sandbox live-preview iframe those same options switch to
  // SameSite=None + Secure + Partitioned so the cross-site iframe actually
  // keeps them (otherwise the session vanishes on every reload).
  const cookieOptions = getAuthCookieOptions()
  const maxAge = 1000 * 60 * 60 * 24 * 7 // 7 days (match JWT expiry)
  res.cookie(getAuthCookieName('token'), token, {
    ...cookieOptions,
    httpOnly: true,
    maxAge,
  })
  res.cookie(getAuthCookieName('sessionId'), session.id!, {
    ...cookieOptions,
    httpOnly: true,
    maxAge,
  })
  // [M1-1] Non-httpOnly session-PRESENCE hint (carries no token — just "1").
  // The bearer token is in-memory + the httpOnly `token` cookie (both
  // JS-unreadable), so on a fresh load the app can't tell "logged in" from
  // "anonymous" without probing the server. This readable hint lets the auth
  // client's initialize() probe the cookie-restore endpoint ONLY when a
  // session plausibly exists — so anonymous/public page loads make ZERO API
  // calls (no /users/me, no 401). A tossed/forged hint only costs one
  // harmless 401 probe; it grants nothing (the real credential stays
  // httpOnly). Cleared by logout alongside the credential cookies.
  res.cookie('mol_auth', '1', {
    ...cookieOptions,
    httpOnly: false,
    maxAge,
  })

  return token
}

/** Options for {@link verifyMiddleware}. */
export interface VerifyMiddlewareOptions {
  /**
   * Decide whether an aging token may be transparently re-issued for this
   * session. The auto-refresh calls `set()`, which rewrites the session cookies
   * AND the non-httpOnly `mol_auth` presence hint — the signal the auth client
   * uses to hydrate a signed-in user on the next page load. Return `false` to
   * skip the refresh for sessions that must never mint that hint (e.g. an
   * anonymous/guest session whose httpOnly cookie authenticates API calls but
   * whose user must not appear signed-in client-side). A thrown error is
   * treated as `false` (refresh is best-effort and fails safe: no hint).
   * Defaults to refreshing every session.
   * @param session - The verified session about to be refreshed.
   * @param req - The current request.
   * @returns Whether the session may be re-issued.
   */
  shouldRefreshSession?: (session: Session, req: MoleculeRequest) => boolean | Promise<boolean>
  /**
   * Whether the `token` cookie is a session on this mount, in BOTH directions.
   * Defaults to `true` for Bearer (browser clients sign in once and every page request
   * carries the cookie), and `false` for a custom header scheme such as Token.
   * Pass `true` explicitly to combine a custom scheme with browser cookie sessions.
   *
   * Pass `false` for a token-only JSON API. Then the cookie is not a credential here:
   * the middleware does not resolve a session from it (and drops one an earlier, laxer
   * mount already resolved from it, even when a supplied header fails verification),
   * and {@link set} does not write it either — so a
   * client that keeps a cookie jar (an HTTP test runner, `curl -b`) never picks up a
   * session it should not have, and stops answering 200 on the step its spec calls
   * "no auth".
   */
  allowCookieSession?: boolean
  /**
   * The `Authorization` scheme this mount accepts and mints: `'Bearer'` (default), or
   * `'Token'` for a Django REST Framework / RealWorld-style API. Defaults to the app's
   * `AUTH_SCHEME` environment value.
   *
   * This is a LABEL, not a second auth mechanism: every route the mount covers accepts the
   * same verifiable JWT, whether it arrives as `Bearer <jwt>` or `Token <jwt>` (both stay
   * accepted). The option decides what {@link set} writes into the sign-in response header
   * — and therefore what the client sends back and what its HTTP client must be configured
   * with (`createFetchClient({ baseURL, authScheme: 'Token' })`).
   */
  scheme?: string
  /**
   * Origins (`https://app.example.com`) that may send cookie-authenticated writes from another
   * site, added to the `APP_ORIGIN` / `SITE_ORIGIN` values (comma-separated) the app already
   * sets for CORS. See {@link verifyMiddleware} for the cross-site write rule they relax.
   */
  trustedOrigins?: readonly string[]
}

/** Methods a browser may send cross-site without changing state (RFC 9110 safe methods). */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Normalize an origin string to its `scheme://host[:port]` form, or `null` when it is not one.
 * @param value - The origin or URL text.
 * @returns The normalized origin, or `null`.
 */
const toOrigin = (value: string): string | null => {
  try {
    const origin = new URL(value.trim()).origin
    return origin === 'null' ? null : origin
  } catch (_error) {
    // Not an absolute URL (an empty or malformed list entry): it trusts nothing.
    return null
  }
}

/**
 * Whether a cookie-carried request is a write another site started (cross-site request forgery).
 *
 * Browsers label every request with `Sec-Fetch-Site`. A write the app's own page sends is
 * `same-origin`; `none` is a request the user started (a typed URL). `same-site` and `cross-site`
 * writes come from another page, which the `SameSite=Lax` session cookie does not stop when the
 * two sites share a registrable domain (tenant apps under one parent domain), and the preview's
 * `SameSite=None` cookie does not stop at all. Requests without the header (HTTP clients, test
 * runners, older browsers) and safe methods keep today's behavior.
 * @param req - The current request.
 * @param trustedOrigins - Extra origins allowed to write with the cookie.
 * @returns The rejected request's site and origin, or `null` when the cookie may be used.
 */
const crossSiteCookieWrite = (
  req: MoleculeRequest,
  trustedOrigins: readonly string[] | undefined,
): { site: string; origin: string } | null => {
  const method = (req as MoleculeRequest & { method?: string }).method?.toUpperCase()
  if (!method || SAFE_METHODS.has(method)) return null
  const rawSite = req.headers['sec-fetch-site']
  const site = (Array.isArray(rawSite) ? rawSite[0] : rawSite)?.trim().toLowerCase()
  if (!site || site === 'same-origin' || site === 'none') return null
  const rawOrigin = req.headers.origin
  const origin = toOrigin((Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin) ?? '')
  if (origin) {
    const configured = [getConfig('APP_ORIGIN'), getConfig('SITE_ORIGIN')]
      .flatMap((value) => (typeof value === 'string' ? value.split(',') : []))
      .concat(trustedOrigins ?? [])
    if (configured.some((entry) => toOrigin(entry) === origin)) return null
  }
  return { site, origin: origin ?? 'none' }
}

/**
 * Middleware that verifies the JWT token from the `Authorization` header and sets `res.locals.session`.
 * Accepts `Bearer` and `Token` (Django REST / RealWorld) plus the configured scheme, on EVERY
 * route the mount covers. Bearer falls back to cookie-based sessions; custom schemes default
 * to header-only sessions. `allowCookieSession` overrides this default in both directions,
 * including whether `set()` writes the session cookie for this
 * request. Records the scheme for `set()` and, when the token came from the header, records the
 * raw token in `res.locals[AUTH_TOKEN_LOCALS_KEY]`. Auto-refreshes tokens older than `JWT_REFRESH_TIME`.
 *
 * **It never answers the request itself.** A request with no accepted credential, with a token
 * that fails verification or has expired, or with a token whose device has been signed out
 * continues to the next handler with NO `res.locals.session` — no 401 is sent here. So one mount
 * in front of every route serves public and protected routes alike: a public route reads the
 * optional viewer with `getUserId(res)` (from `@molecule/api-bonds-default-express`, `null`
 * when signed out), and a route that requires sign-in answers 401 itself when that is `null`,
 * in the app's own error shape. `authorizers.auth()` is the same check as route middleware.
 *
 * **The cookie does not authenticate another site's writes.** A POST, PUT, PATCH or DELETE that
 * carries only the session cookie, and that the browser labels `Sec-Fetch-Site: same-site` or
 * `cross-site`, continues without a session (the request reaches the route signed out) unless
 * its `Origin` is listed in `APP_ORIGIN`, `SITE_ORIGIN` or `trustedOrigins`. The app's own pages
 * (`same-origin`), `Authorization` headers, safe methods and clients that send no
 * `Sec-Fetch-Site` are unaffected.
 * @param options - {@link VerifyMiddlewareOptions} controlling the auto-refresh, cookie policy, scheme and trusted origins.
 * @returns An Express-compatible middleware function.
 */
export const verifyMiddleware =
  (options?: VerifyMiddlewareOptions): MoleculeRequestHandler =>
  async (req, res, next) => {
    try {
      // Record THIS mount's cookie policy and scheme for the rest of the request,
      // before any early return: `set()` reads both (so a token-only API writes no
      // cookie from the sign-in response on, and labels its token with this mount's
      // scheme) and a later, stricter mount reads it to know it may strip a session
      // an earlier one resolved out of the cookie. The sign-in request itself carries
      // no token, so the write cannot sit behind the token lookup below.
      const scheme = normalizeAuthScheme(
        options?.scheme ?? getConfiguredAuthScheme(),
        options?.scheme === undefined ? 'AUTH_SCHEME' : 'verifyMiddleware({ scheme })',
      )
      res.locals[AUTH_SCHEME_LOCALS_KEY] = scheme
      const allowCookieSession =
        options?.allowCookieSession ?? scheme.toLowerCase() === DEFAULT_AUTH_SCHEME.toLowerCase()
      res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY] = allowCookieSession

      // Enforce this mount's policy before attempting a header credential. A later failure
      // (invalid signature, missing device or revoked device) must not leave the earlier
      // cookie session authenticated. Header-resolved sessions retain their existing policy.
      if (!allowCookieSession && res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY] === 'cookie') {
        delete res.locals.session
        delete res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]
      }

      // Get token from Authorization header, falling back to the `token`
      // cookie that `set()` writes alongside the header. The JSDoc above
      // promises this fallback for browser clients; without it the cookie
      // we hand out is decorative — every page-driven request after login
      // gets a 401, even though the cookie is sitting right there. We still
      // verify the signature via `jwtVerify` so a tampered cookie value is
      // never trusted (no decode-fallback bypass).
      const rawAuth = req.headers.authorization
      const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth
      // `<scheme> <jwt>`: `Bearer`, `Token` (the scheme Django REST Framework and
      // the RealWorld spec use), or whatever this app configured. The scheme only
      // labels the credential — the same JWT is verified the same way.
      const authMatch = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) +(.+)$/.exec((authHeader ?? '').trim())
      const acceptedSchemes = new Set<string>([...BASE_AUTH_SCHEMES, scheme.toLowerCase()])
      const headerToken =
        authMatch && acceptedSchemes.has(authMatch[1].toLowerCase()) ? authMatch[2].trim() : null
      const cookieToken = readAuthCookie(req.cookies, 'token')
      let usableCookie =
        !headerToken && allowCookieSession && typeof cookieToken === 'string' && cookieToken
          ? cookieToken
          : null
      const forged = usableCookie ? crossSiteCookieWrite(req, options?.trustedOrigins) : null
      if (forged) {
        usableCookie = null
        logger.warn(
          `Ignored the session cookie on a ${forged.site} write from origin ${forged.origin}. ` +
            'If that origin is this app, add it to APP_ORIGIN or verifyMiddleware({ trustedOrigins }).',
        )
      }
      const token = headerToken ?? usableCookie

      if (!token) {
        return next()
      }

      // Try to verify the token.
      let session: Session | null = null

      try {
        session = (await jwtVerify(token)) as Session
      } catch (_error) {
        // Token is invalid or expired — do NOT accept unverified tokens.
        // Previous code used decode() (no signature check) as a fallback,
        // which allowed expired/tampered tokens to be accepted if a cookie matched.
        // This was an authentication bypass. Require re-authentication instead.
      }

      if (session?.userId && session?.deviceId) {
        // Server-side session revocation. A logged-out / remotely-revoked /
        // password-reset device row is deleted; that MUST invalidate every copy
        // of the JWT, not just the browser that called logout. Without this a
        // valid signature alone keeps the session alive until natural expiry
        // (default 7 days), so logout is purely cosmetic. Check BEFORE exposing
        // the session so a revoked token never reaches a handler.
        if (!(await isDeviceActive(session.deviceId))) {
          return next()
        }

        res.locals.session = session
        // Record HOW the session was resolved, so a later mount with
        // `allowCookieSession: false` can drop a cookie-resolved session (and only
        // that one) — see {@link AUTH_SESSION_SOURCE_LOCALS_KEY}.
        const sessionSource: AuthSessionSource = headerToken ? 'header' : 'cookie'
        res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY] = sessionSource
        // Hand a header-authenticated client its own credential back (readSelf echoes
        // it as `accessToken`). NEVER for a cookie-resolved session: that would expose
        // the httpOnly token to JavaScript, which is the one thing the cookie prevents.
        if (sessionSource === 'header' && headerToken) {
          res.locals[AUTH_TOKEN_LOCALS_KEY] = headerToken
        }

        // Auto-refresh the token if it's old enough.
        try {
          const decoded = (await decode(token)) as { iat?: number } | null
          if (decoded?.iat) {
            const tokenAge = Date.now() - decoded.iat * 1000
            if (
              tokenAge > getJwtRefreshTime() &&
              (await options?.shouldRefreshSession?.(session, req)) !== false
            ) {
              // Update device last seen timestamp via bond.
              await get<{ updateLastSeen(deviceId: string): Promise<void> }>(
                'device',
              )?.updateLastSeen(session.deviceId)

              // Issue a fresh token.
              await setAsync(req, res, session)
            }
          }
        } catch (_error) {
          // Non-critical — token refresh is best-effort; continue with existing
          // session. A throwing shouldRefreshSession lands here too, which is the
          // safe direction: no re-issue, no `mol_auth` hint.
        }
      }
    } catch (error) {
      logger.error('authorization.verify error:', error)
    }

    return next()
  }
