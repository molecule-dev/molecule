import crypto, { randomUUID } from 'node:crypto'

import { get, getAnalytics, getLogger } from '@molecule/api-bond'
import { get as getConfig } from '@molecule/api-config'
import { create as storeCreate, findById, findOne, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'
import { create as resourceCreate } from '@molecule/api-resource'
import type { DeviceService } from '@molecule/api-resource-device'

import * as authorization from '../authorization.js'
import { MAX_BIO_LENGTH, propsSchema } from '../schema.js'
import type * as types from '../types.js'
import { fetchAvatarDataUri } from '../utilities/fetchAvatarDataUri.js'
import { normalizeEmail } from '../utilities/normalizeEmail.js'
import { stripSensitiveUserColumns } from '../utilities/stripSensitiveUserColumns.js'
import { USERNAME_STRIP_RE } from '../utilities/username.js'

const analytics = getAnalytics()
const logger = getLogger()

/**
 * Constant-time comparison of two strings. Returns `false` on length mismatch
 * (lengths are not secret here) and otherwise uses `crypto.timingSafeEqual`, so
 * the OAuth state ↔ cookie check does not leak via comparison timing.
 * @param a - First string.
 * @param b - Second string.
 * @returns `true` if the strings are equal.
 */
const timingSafeEqualString = (a: string, b: string): boolean => {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) {
    return false
  }
  return crypto.timingSafeEqual(ab, bb)
}

/** Request body for OAuth login, including the OAuth server name, authorization code, and PKCE verifier. */
export interface LogInOAuthRequest extends MoleculeRequest {
  body: {
    server?: string
    code?: string
    state?: string
    codeVerifier?: string
    redirect_uri?: string
    deviceName?: string
  }
}

/**
 * Logs in or creates a user via OAuth. Verifies the authorization code with the bonded OAuth
 * provider (`get('oauth', serverName)`), then either finds an existing user by oauthServer+oauthId
 * or creates a new one with a unique username. Sets JWT authorization and creates a session device.
 *
 * `schema` is optional and defaults to this package's `propsSchema`; supply one only when the
 * app constrains or extends user props. It must expose `safeParse` — a stub fails the OAuth
 * account-creation request with 400 `resource.error.unknownError`.
 * @param resource - The user resource configuration: `{ name, tableName, schema? }`.
 * @param resource.name - The resource name used in error messages.
 * @param resource.tableName - The database table name for users.
 * @param resource.schema - Optional Zod schema validated when a new OAuth account is created. Defaults to `propsSchema`.
 * @returns A request handler that responds with `{ statusCode: 200, body: { props } }` on success.
 */
export const logInOAuth = ({ name, tableName, schema = propsSchema }: types.HandlerResource) => {
  const createResource = resourceCreate<types.CreateOAuthProps, types.Props>({
    name,
    tableName,
    schema,
  })

  return async (req: LogInOAuthRequest, res: MoleculeResponse) => {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}

    const flowCookies = req.cookies
    const isProd = getConfig<string>('NODE_ENV') === 'production'
    const rawCookieProvider = isProd
      ? flowCookies?.[authorization.getAuthCookieName('oauth_provider')]
      : (flowCookies?.[authorization.getAuthCookieName('oauth_provider')] ??
        flowCookies?.oauth_provider)
    const cookieProvider =
      typeof rawCookieProvider === 'string' && rawCookieProvider ? rawCookieProvider : undefined
    const bodyServer = typeof body.server === 'string' && body.server ? body.server : undefined
    const server = bodyServer ?? cookieProvider

    const clearProviderCookies = (): void => {
      if (typeof res.clearCookie === 'function') {
        const cookieOptions = authorization.getAuthCookieOptions()
        res.clearCookie(authorization.getAuthCookieName('oauth_provider'), {
          ...cookieOptions,
        })
        res.clearCookie('oauth_provider', { path: '/' })
        res.clearCookie('mol_oauth_provider', {
          ...cookieOptions,
        })
        res.clearCookie('mol_oauth_provider', { path: '/' })
      }
    }

    if (!server || typeof body.code !== 'string' || !body.code) {
      return {
        statusCode: 400,
        body: { error: t('user.error.badRequest'), errorKey: 'user.error.badRequest' },
      }
    }

    const trackStateMismatch = (): void => {
      analytics
        .track({
          name: 'user.login_failed',
          properties: { reason: 'oauth_state_mismatch', provider: server },
        })
        .catch((error) => {
          logger.debug('user.login_failed analytics track failed', { error })
        })
    }

    // Validate the OAuth CSRF state parameter. This is MANDATORY, not gated on
    // whether the (attacker-controlled) request happened to send a `state` —
    // otherwise a forged cross-site callback that simply omits `state` would
    // skip the check entirely (login-CSRF / session fixation: the attacker
    // plants their own session in the victim's browser). The `oauth_state`
    // cookie is set by GET /users/oauth/:provider; callback `state` must equal
    // it. Deployments that genuinely don't wire the state-cookie endpoint can
    // opt out with OAUTH_REQUIRE_STATE=false, but the secure behavior ships ON
    // by default and is NEVER relaxed based on request presence.
    const requireState = getConfig<string>('OAUTH_REQUIRE_STATE', 'true') !== 'false'
    if (requireState) {
      // In production the state cookie is `__Host-`-prefixed (unshadowable by a
      // sibling subdomain). [C4-1] We must NOT accept the plain name in production:
      // a tenant on a sibling `*.molecule.dev` preview can toss a `.molecule.dev`
      // plain `oauth_state` cookie, and a plain-name fallback would let that tossed
      // value satisfy the CSRF check (login-CSRF / session fixation). `__Host-`
      // cookies cannot carry a Domain, so they can't be tossed. oauth_state has a
      // 10-min TTL, so there is no legacy plain cookie to support — drop the fallback
      // in production. In dev (no `__Host-`) the plain name is the real cookie.
      const cookieState = isProd
        ? flowCookies?.[authorization.getAuthCookieName('oauth_state')]
        : (flowCookies?.[authorization.getAuthCookieName('oauth_state')] ??
          flowCookies?.oauth_state)

      // The state cookie is one-time use — always clear it, match or not. Clear
      // BOTH names so a leftover plain/prefixed copy can't linger. The CLEAR must
      // carry the SAME attributes the initiation endpoint SET it with
      // (getAuthCookieOptions: Secure + Path=/ in prod; + SameSite=None +
      // Partitioned in the sandbox live-preview) or the browser won't match &
      // delete the (partitioned) cookie.
      const clearStateCookie = (): void => {
        if (typeof res.clearCookie === 'function') {
          res.clearCookie(authorization.getAuthCookieName('oauth_state'), {
            ...authorization.getAuthCookieOptions(),
          })
          res.clearCookie('oauth_state', { path: '/' })
        }
      }
      const providerMismatch =
        bodyServer !== undefined &&
        cookieProvider !== undefined &&
        !timingSafeEqualString(cookieProvider, bodyServer)
      if (
        providerMismatch ||
        typeof body.state !== 'string' ||
        !body.state ||
        typeof cookieState !== 'string' ||
        !cookieState ||
        !timingSafeEqualString(cookieState, body.state)
      ) {
        clearStateCookie()
        clearProviderCookies()
        trackStateMismatch()
        return {
          statusCode: 403,
          body: {
            error: t('user.error.oauthStateMismatch', undefined, {
              defaultValue: 'OAuth state mismatch — possible CSRF attack',
            }),
            errorKey: 'user.error.oauthStateMismatch',
          },
        }
      }
      clearStateCookie()
    } else if (
      bodyServer !== undefined &&
      cookieProvider !== undefined &&
      !timingSafeEqualString(cookieProvider, bodyServer)
    ) {
      clearProviderCookies()
      trackStateMismatch()
      return {
        statusCode: 403,
        body: {
          error: t('user.error.oauthStateMismatch', undefined, {
            defaultValue: 'OAuth state mismatch — possible CSRF attack',
          }),
          errorKey: 'user.error.oauthStateMismatch',
        },
      }
    }
    clearProviderCookies()

    // [M1-1] Read the PKCE code_verifier from the httpOnly cookie set by the OAuth
    // initiation endpoint — SERVER-SIDE, never trusting a client-supplied body value.
    // The verifier is the per-session secret that binds the authorization code to THIS
    // session (S256). Trusting `body.codeVerifier` would let an attacker replay a
    // victim's intercepted code with their own verifier (authorization-code injection,
    // RFC 9700 §2.1). One-time use: cleared whether or not verification succeeds. The
    // body fallback is only for legacy consumers that never set the cookie — the random
    // S256 challenge issued at initiation is the actual injection guard either way.
    const verifierCookies = req.cookies
    const cookieVerifier =
      getConfig<string>('NODE_ENV') === 'production'
        ? verifierCookies?.[authorization.getAuthCookieName('oauth_verifier')]
        : (verifierCookies?.[authorization.getAuthCookieName('oauth_verifier')] ??
          verifierCookies?.oauth_verifier)

    if (typeof res.clearCookie === 'function') {
      // Same one-time-use clear as oauth_state: match the SET attributes
      // (Partitioned + SameSite=None + Secure in the live-preview) so the
      // deletion hits the right cookie jar.
      res.clearCookie(authorization.getAuthCookieName('oauth_verifier'), {
        ...authorization.getAuthCookieOptions(),
      })
      res.clearCookie('oauth_verifier', { path: '/' })
    }
    const codeVerifier = typeof cookieVerifier === 'string' ? cookieVerifier : body.codeVerifier

    const oauthProvider = get<{
      verify(
        code: string,
        codeVerifier?: string,
        redirectUri?: string,
      ): Promise<{
        username?: string
        name?: string
        /** Short provider-profile biography (GitHub/GitLab `bio`, X `description`). */
        bio?: string
        /** Provider profile-image URL (Google `picture`, GitHub/GitLab `avatar_url`, X `profile_image_url`). */
        avatar?: string
        email?: string
        /**
         * Whether the provider affirmatively verified the user controls this
         * email mailbox. Only an explicit `true` is trusted — see
         * `@molecule/api-oauth`'s `OAuthUserProps.emailVerified`.
         */
        emailVerified?: boolean
        oauthServer: string
        oauthId: string
        oauthData: unknown
      } | null>
    }>('oauth', server)
    if (!oauthProvider) {
      return {
        statusCode: 400,
        body: {
          error: t('user.error.oauthServerNotConfigured', { server }),
          errorKey: 'user.error.oauthServerNotConfigured',
        },
      }
    }

    try {
      // Verify the OAuth code with the bonded provider.
      // SECURITY: do NOT pass the client-supplied `body.redirect_uri` — it is a value
      // the browser controls, but the token-exchange redirect_uri MUST equal the one
      // used to build the authorization request. That URI is `APP_ORIGIN` plus the
      // sanitized same-origin path the flow started on (e.g. `/login`) — persisted
      // at initiation in the httpOnly `oauth_redirect` cookie so the exchange can
      // reconstruct it byte-for-byte (RFC 6749 §4.1.3; GitHub/Google reject with
      // `redirect_uri_mismatch` otherwise) without trusting the request body.
      const redirectCookies = req.cookies
      const cookieRedirect =
        getConfig<string>('NODE_ENV') === 'production'
          ? redirectCookies?.[authorization.getAuthCookieName('oauth_redirect')]
          : (redirectCookies?.[authorization.getAuthCookieName('oauth_redirect')] ??
            redirectCookies?.oauth_redirect)
      if (typeof res.clearCookie === 'function') {
        res.clearCookie(authorization.getAuthCookieName('oauth_redirect'), {
          ...authorization.getAuthCookieOptions(),
        })
        res.clearCookie('oauth_redirect', { path: '/' })
      }
      const appOrigin = getConfig<string>('APP_ORIGIN', '')
      // Re-validate defensively (same rule the initiation applied) so a planted
      // cookie can never turn the exchange redirect_uri into an open redirect.
      const safeRedirectPath =
        typeof cookieRedirect === 'string' &&
        cookieRedirect.startsWith('/') &&
        !cookieRedirect.startsWith('//') &&
        !cookieRedirect.includes('\\')
          ? cookieRedirect
          : ''
      const oauthProps = await oauthProvider.verify(
        body.code,
        codeVerifier,
        appOrigin ? `${appOrigin}${safeRedirectPath}` : undefined,
      )

      if (!oauthProps?.oauthId || !oauthProps?.oauthServer) {
        analytics
          .track({
            name: 'user.login_failed',
            properties: { reason: 'oauth_verification_failed', provider: server },
          })
          .catch((error) => {
            logger.debug('user.login_failed analytics track failed', { error })
          })
        return {
          statusCode: 403,
          body: {
            error: t('user.error.oauthVerificationFailed'),
            errorKey: 'user.error.oauthVerificationFailed',
          },
        }
      }

      // Normalize the provider email once so storage and every collision
      // lookup compare the same canonical form — a case/whitespace variant
      // (`Foo@x.com` vs `foo@x.com`) must not slip past the UNIQUE column.
      const email = normalizeEmail(oauthProps.email)
      // Only an explicit provider-verified flag counts as proof of mailbox
      // ownership. Undefined/false from a provider that can't confirm is
      // treated as unverified.
      const oauthEmailVerified = oauthProps.emailVerified === true

      // Check if a user already exists with this OAuth ID.
      let user = await findOne<types.Props>(tableName, [
        { field: 'oauthServer', operator: '=', value: oauthProps.oauthServer },
        { field: 'oauthId', operator: '=', value: oauthProps.oauthId },
      ])

      if (!user) {
        // Account-takeover + UNIQUE-crash guard. An OAuth login whose email
        // already belongs to ANOTHER account must never silently create a
        // second user (the `email` column is UNIQUE, so that throws and
        // surfaces as an opaque 500). What we do on collision depends on who
        // can prove they own the mailbox:
        //
        //  • OAuth email is provider-VERIFIED and the existing account is
        //    UNVERIFIED → the OAuth user is the proven owner and the existing
        //    account never proved ownership (classic squatting: an unverified
        //    local signup at someone else's address). Link this provider into
        //    the existing account so the verified owner isn't locked out.
        //  • Otherwise (OAuth email unverified, OR the existing account is
        //    already verified) → do NOT auto-link; an unverified provider email
        //    could be typo-squatted/compromised, and we never wrest a verified
        //    account away. Reject with an actionable 409.
        if (email) {
          const existingByEmail = await findOne<types.Props>(tableName, [
            { field: 'email', operator: '=', value: email },
          ])
          if (existingByEmail) {
            const existingVerified = existingByEmail.emailVerified === true

            if (oauthEmailVerified && !existingVerified) {
              // Trust the provider-verified owner: link this OAuth identity
              // into the existing (unverified) account and mark it verified.
              // Also reset twoFactorEnabled — the squatter's prior 2FA state must
              // not carry over onto an account a different verified human now owns.
              await updateById(tableName, existingByEmail.id, {
                oauthServer: oauthProps.oauthServer,
                oauthId: oauthProps.oauthId,
                oauthData: JSON.stringify(oauthProps.oauthData),
                emailVerified: true,
                email,
                twoFactorEnabled: false,
                updatedAt: new Date().toISOString(),
              })

              // PRE-ACCOUNT-HIJACKING DEFENSE. The pre-existing unverified row
              // could be a squatter who registered the victim's email with a
              // password (and 2FA) THEY control — and may already hold a live
              // session. Now that a provider-verified human owns this email,
              // every prior credential on the row is untrusted: wipe the
              // password / reset-token / 2FA secrets so the squatter's password
              // can no longer authenticate via POST /users/log-in, and revoke
              // all existing devices/sessions so any session the squatter
              // already holds is killed. A fresh session for the verified owner
              // is issued below (device.createOrUpdate → authorization.set).
              await updateById(`${tableName}Secrets`, existingByEmail.id, {
                passwordHash: null,
                passwordResetToken: null,
                passwordResetTokenAt: null,
                pendingTwoFactorSecret: null,
                twoFactorSecret: null,
                lastTwoFactorTimeStep: null,
              })

              try {
                await get<{ deleteByUserId(userId: string): Promise<void> }>(
                  'device',
                )?.deleteByUserId(existingByEmail.id)
                // Evict this process's positive device-exists cache so any live
                // session the squatter holds is rejected on its next request,
                // not after the cache TTL — immediate in-process revocation.
                authorization.invalidateAllDeviceExistsCache()
              } catch (err) {
                logger.warn('Failed to revoke prior sessions while claiming squatted account', {
                  userId: existingByEmail.id,
                  error: err,
                })
              }

              analytics
                .track({
                  name: 'user.oauth_linked',
                  userId: existingByEmail.id,
                  properties: {
                    provider: oauthProps.oauthServer,
                    reason: 'verified_email_claimed_unverified_account',
                  },
                })
                .catch((err) => {
                  logger.debug('Failed to track user.oauth_linked', { error: err })
                })

              // Re-read the merged row so the response + session reflect DB truth.
              user = (await findById<types.Props>(tableName, existingByEmail.id)) ?? existingByEmail
            } else {
              analytics
                .track({
                  name: 'user.login_failed',
                  properties: {
                    reason: 'oauth_email_collision',
                    provider: oauthProps.oauthServer,
                  },
                })
                .catch((err) => {
                  logger.debug('Failed to track user.login_failed', { error: err })
                })
              return {
                statusCode: 409,
                body: {
                  error: t('user.error.oauthEmailCollision', undefined, {
                    defaultValue:
                      'An account already exists for this email. Please sign in with your original method, then link this provider from your account settings.',
                  }),
                  errorKey: 'user.error.oauthEmailCollision',
                },
              }
            }
          }
        }
      }

      if (!user) {
        // Create a new user.
        const id = randomUUID()

        // Derive a username from the OAuth profile. Bonds return
        // `{provider_username}@{provider_name}` (e.g. `vialoh@github`) — the
        // part before the `@` is the user's own handle on that provider, so
        // claim it as-is rather than flattening the whole string into a mash
        // like `vialohgithub`. A bond that ignores the `handle@provider`
        // format (no `@` at all) still works: the whole string IS the handle
        // then. When no usable handle exists at all, fall back to the
        // provider id — never to the flattened provider name (`github`),
        // which the full-string sanitize would produce.
        const sanitize = (raw: string): string =>
          raw
            .replace(USERNAME_STRIP_RE, '')
            .replace(/^[^A-Za-z0-9]+/, '')
            .substring(0, 255)
        const base =
          sanitize((oauthProps.username || '').split('@')[0]) ||
          sanitize(oauthProps.oauthId) ||
          `user${id.substring(0, 8)}`

        // Claim a free username: the handle itself first, then short numeric
        // suffixes (`vialoh2`, `vialoh3`, …) that still read as human, then
        // id-based suffixes that are effectively collision-free. Every
        // candidate is re-checked against the table, so the loop only exits
        // on a name no row holds; once the attempt budget is spent the last
        // candidate is accepted (near-unique, like the historical one-shot
        // fallback) instead of failing the signup. Trim the BASE (not the
        // suffixed string) so the suffix always survives the 255-char cap —
        // trimming after would re-create the taken base when base is at the
        // cap and the loop could never converge.
        let username = base
        for (let attempt = 1; ; attempt++) {
          const existing = await findOne<{ id: string }>(tableName, [
            { field: 'username', operator: '=', value: username },
          ])
          if (!existing || attempt > 20) break
          const suffix = attempt <= 10 ? String(attempt + 1) : `${id.substring(0, 8)}${attempt}`
          username = `${base.substring(0, 255 - suffix.length)}${suffix}`
        }

        // Prefer the provider's display name; when the provider exposes none
        // (or the scope didn't include it), fall back to the local part of the
        // email address ("jane" from "jane@example.com") — never the sanitized
        // username, which reads as line noise in greetings/emails.
        const displayName =
          oauthProps.name || (email ? email.split('@')[0] : undefined) || undefined

        // A provider bio (GitHub/GitLab `bio`, X `description`) is persisted
        // when present, truncated to the schema cap so a long provider bio
        // can't fail account creation.
        const bio = oauthProps.bio ? oauthProps.bio.substring(0, MAX_BIO_LENGTH) : undefined

        // Copy the provider's profile image onto OUR side as an inline
        // data-URI — the stored avatar must never reference a third-party
        // domain (provider URLs expire, and hot-linking leaks every viewer's
        // request to the provider's CDN). Best-effort: any fetch refusal or
        // failure simply means no avatar.
        const avatar = oauthProps.avatar ? await fetchAvatarDataUri(oauthProps.avatar) : undefined

        const createResponse = await createResource({
          props: {
            username,
            name: displayName,
            ...(bio ? { bio } : {}),
            ...(avatar ? { avatar } : {}),
            email: email || null,
            emailVerified: oauthEmailVerified,
            oauthServer: oauthProps.oauthServer,
            oauthId: oauthProps.oauthId,
            oauthData:
              oauthProps.oauthData &&
              typeof oauthProps.oauthData === 'object' &&
              !Array.isArray(oauthProps.oauthData)
                ? { ...oauthProps.oauthData }
                : undefined,
          },
          id,
        })

        if (createResponse?.statusCode === 201) {
          user = createResponse.body?.props ?? null
        }

        if (!user) {
          // The insert failed. The most likely non-bug cause is a TOCTOU race:
          // a concurrent request created an account with this same email
          // between our pre-check and this insert, so the UNIQUE constraint
          // rejected it. Detect that DB-agnostically (no provider-specific
          // error codes) by re-checking the email, and surface a clean 409
          // instead of an opaque 500.
          if (email) {
            const racedByEmail = await findOne<{ id: string }>(tableName, [
              { field: 'email', operator: '=', value: email },
            ])
            if (racedByEmail) {
              analytics
                .track({
                  name: 'user.login_failed',
                  properties: {
                    reason: 'oauth_email_collision_race',
                    provider: oauthProps.oauthServer,
                  },
                })
                .catch((err) => {
                  logger.debug('Failed to track user.login_failed', { error: err })
                })
              return {
                statusCode: 409,
                body: {
                  error: t('user.error.oauthEmailCollision', undefined, {
                    defaultValue:
                      'An account already exists for this email. Please sign in with your original method, then link this provider from your account settings.',
                  }),
                  errorKey: 'user.error.oauthEmailCollision',
                },
              }
            }
          }

          return {
            statusCode: 500,
            body: {
              error: t('user.error.failedToCreateUser'),
              errorKey: 'user.error.failedToCreateUser',
            },
          }
        }

        // Create secrets row (no password for OAuth users).
        await storeCreate(`${tableName}Secrets`, { id }).catch((err) => {
          logger.warn('Failed to store OAuth secrets', { userId: id, error: err })
        })

        analytics
          .track({
            name: 'user.signup',
            userId: user.id,
            properties: { method: 'oauth', provider: oauthProps.oauthServer },
          })
          .catch((error) => {
            logger.debug('user.signup analytics track failed', { error, userId: user?.id })
          })
        analytics
          .identify({
            userId: user.id,
            email: oauthProps.email || undefined,
            name: displayName,
          })
          .catch((error) => {
            logger.debug('user.signup analytics identify failed', { error, userId: id })
          })
      } else {
        // Backfill a BLANK display name/bio/avatar from the provider profile
        // (accounts created before profile capture existed, or whose provider
        // only now exposes them). Fill-if-empty only — a value the user set
        // themselves is never overwritten.
        const backfill: Record<string, string | boolean> = {}
        if (!user.name) {
          const fallbackName =
            oauthProps.name || (email ? email.split('@')[0] : undefined) || undefined
          if (fallbackName) backfill.name = fallbackName
        }
        // Backfill a MISSING email from a provider-VERIFIED address — accounts
        // created while a provider bond could not see the user's address (the
        // GitHub bond long read only the PUBLIC profile email, null for most
        // users) have none at all. Strictly non-destructive: only when the
        // account has no email, the provider affirmatively verified the
        // address, and NO other account already holds it — the
        // verified-owner-claim logic is for CREATION; a backfill never wrests
        // an address away from an existing row. An account already holding the
        // same address UNverified gets it upgraded to verified instead (the
        // provider just proved ownership of exactly that address).
        if (email && oauthEmailVerified) {
          if (!user.email) {
            const emailTaken = await findOne<{ id: string }>(tableName, [
              { field: 'email', operator: '=', value: email },
            ])
            if (!emailTaken) {
              backfill.email = email
              backfill.emailVerified = true
            }
          } else if (user.email === email && user.emailVerified !== true) {
            backfill.emailVerified = true
          }
        }
        if (!user.bio && oauthProps.bio) {
          backfill.bio = oauthProps.bio.substring(0, MAX_BIO_LENGTH)
        }
        if (!user.avatar && oauthProps.avatar) {
          // Same re-hosting as at creation: inline data-URI, never a
          // third-party URL. Best-effort — a failed fetch backfills nothing.
          const fetched = await fetchAvatarDataUri(oauthProps.avatar)
          if (fetched) backfill.avatar = fetched
        }

        // Update OAuth data on existing user.
        await updateById(tableName, user.id, {
          ...backfill,
          oauthData: JSON.stringify(oauthProps.oauthData),
          updatedAt: new Date().toISOString(),
        }).catch((err) => {
          logger.warn('Failed to update OAuth data', { userId: user!.id, error: err })
        })
        // Reflect the backfill in the session/user payload we return.
        user = { ...user, ...backfill }

        analytics
          .track({
            name: 'user.login',
            userId: user.id,
            properties: { method: 'oauth', provider: oauthProps.oauthServer },
          })
          .catch((error) => {
            logger.debug('user.login analytics track failed', { error, userId: user?.id })
          })
      }

      // SECURITY (M4): if the account has two-factor enabled, an OAuth login must
      // NOT issue a session on its own — otherwise anyone who compromises the
      // linked provider account bypasses the 2FA the user deliberately turned on.
      // OAuth's single-use authorization code cannot carry the "resubmit with the
      // TOTP" round-trip the password flow uses, so we fail CLOSED and direct the
      // user to complete 2FA via password sign-in. (A native OAuth-2FA completion
      // — a short-lived pending token + a verify endpoint + the picker UI — is a
      // tracked follow-on; this closes the bypass safely without that flow.)
      if (user.twoFactorEnabled) {
        return {
          statusCode: 403,
          body: {
            error: t('user.error.twoFactorRequiresPassword', undefined, {
              defaultValue:
                'Two-factor authentication is enabled on this account. Sign in with your email and password to continue.',
            }),
            errorKey: 'user.error.twoFactorRequiresPassword',
            twoFactorRequired: true,
          },
        }
      }

      const device = get<DeviceService>('device')
      const deviceName = body.deviceName || 'Unknown'
      const deviceId = await (device?.createSession
        ? device.createSession(user.id, deviceName)
        : device?.createOrUpdate(user.id, deviceName))

      if (!deviceId) {
        return {
          statusCode: 500,
          body: {
            error: t('user.error.failedToCreateSession'),
            errorKey: 'user.error.failedToCreateSession',
          },
        }
      }

      // Set authorization.
      await authorization.setAsync(req, res, {
        userId: user.id,
        deviceId,
        oauthServer: oauthProps.oauthServer,
        oauthId: oauthProps.oauthId,
      })

      return {
        statusCode: 200,
        body: { props: stripSensitiveUserColumns(user as Record<string, unknown>) },
      }
    } catch (error) {
      // Never log the raw error here: an OAuth verify failure rethrows an
      // error whose attached request/response could carry the token-exchange
      // body (client_secret, code) or an Authorization header. Log only the
      // message (CWE-532).
      logger.error('OAuth login failed:', error instanceof Error ? error.message : String(error))
      return {
        statusCode: 500,
        body: { error: t('user.error.oauthLoginFailed'), errorKey: 'user.error.oauthLoginFailed' },
      }
    }
  }
}
