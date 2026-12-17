/**
 * Okta SSO provider implementation (OIDC Authorization Code flow).
 *
 * @module
 */

import type { SsoExchangeResult, SsoProvider } from '@molecule/api-sso'

import {
  basicAuthorization,
  failure,
  invalidResponse,
  isRecord,
  OktaApiError,
  oktaRequest,
  requireClientId,
  requireClientSecret,
  resolveOktaConfig,
  stringOf,
} from './client.js'
import { verifyIdToken } from './id-token.js'
import { toSsoProfile } from './normalize.js'
import { isCodeChallenge, isCodeVerifier } from './pkce.js'
import type { OktaAuthorizationUrlParams, OktaExchangeCodeParams } from './types.js'

/** The scopes requested when `scopes` is not passed. */
export const OKTA_DEFAULT_SCOPES: readonly string[] = ['openid', 'profile', 'email']

/**
 * Okta token-endpoint error codes caused by the end user's callback (an
 * expired, reused or foreign authorization code, or a PKCE verifier that does
 * not match), not by a fault: thrown, but not reported to bond telemetry.
 */
const USER_CAUSED_TOKEN_ERRORS = ['invalid_grant'] as const

/** One OAuth scope token (RFC 6749 §3.3). */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/

/**
 * Trims a string and treats blank as absent.
 * @param value - The value to read.
 * @returns The trimmed string, or `undefined` when absent or blank.
 */
const present = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/**
 * Checks a redirect URI: the absolute http(s) URL of the app's callback route.
 * @param value - The `redirectUri` the caller passed.
 * @param operation - The calling function, for the message.
 * @returns The trimmed URI.
 * @throws {TypeError} When it is missing, relative, or not http(s).
 */
const requireRedirectUri = (value: unknown, operation: string): string => {
  const redirectUri = present(value)
  let protocol: string | undefined
  try {
    protocol = redirectUri ? new URL(redirectUri).protocol : undefined
  } catch (_error) {
    // Intentional: a relative or malformed URI is reported just below.
    protocol = undefined
  }
  if (!redirectUri || (protocol !== 'https:' && protocol !== 'http:')) {
    throw new TypeError(
      `Okta ${operation} needs \`redirectUri\` as the absolute http(s) URL of your callback ` +
        "route (e.g. 'https://app.example.com/auth/sso/callback'), listed under Sign-in " +
        'redirect URIs of the Okta app integration' +
        (operation === 'exchangeCode()'
          ? ' and identical to the one passed to getAuthorizationUrl() — Okta requires it on the code exchange'
          : '') +
        `; got ${JSON.stringify(value)}.`,
    )
  }
  return redirectUri
}

/**
 * Checks an optional `nonce`: absent, or a non-blank string.
 * @param value - The `nonce` the caller passed.
 * @param operation - The calling function, for the message.
 * @returns The nonce, verbatim, or `undefined`.
 * @throws {TypeError} When it is set but blank.
 */
const optionalNonce = (value: string | undefined, operation: string): string | undefined => {
  if (value === undefined) return undefined
  if (!present(value)) {
    throw new TypeError(
      `Okta ${operation} got a blank \`nonce\`: pass createNonce()'s value, or leave it out.`,
    )
  }
  return value
}

/**
 * Builds the `scope` parameter: `openid` first, then the requested scopes,
 * each once.
 * @param scopes - The requested scopes, or `undefined` for the defaults.
 * @returns The space-separated scope list.
 * @throws {TypeError} When a scope is not a single RFC 6749 scope token.
 */
const scopeParameter = (scopes: readonly string[] | undefined): string => {
  const requested = scopes ?? OKTA_DEFAULT_SCOPES
  for (const scope of requested) {
    if (typeof scope !== 'string' || !SCOPE_TOKEN.test(scope)) {
      throw new TypeError(
        `Okta getAuthorizationUrl() got an invalid scope ${JSON.stringify(scope)}: pass each ` +
          "scope as its own array entry, e.g. ['openid', 'profile', 'email', 'groups'].",
      )
    }
  }
  return [...new Set(['openid', ...requested])].join(' ')
}

/**
 * Builds the Okta URL that starts an SSO sign-in
 * (`GET <base>/oauth2/<authServerId>/v1/authorize`). Synchronous: no network
 * call.
 *
 * Sends `client_id` (from `OKTA_CLIENT_ID`), `redirect_uri`,
 * `response_type=code`, `scope` (`openid profile email` by default) and
 * `state`; plus `nonce`, `code_challenge` with `code_challenge_method=S256`,
 * `idp` (from `connectionId`) and `login_hint` for each one set.
 *
 * Routing: `OKTA_DOMAIN` fixes the Okta org. `connectionId` — an Okta
 * Identity Provider ID (`0oa…`) — is sent as `idp` to skip Okta's sign-in page
 * and go straight to that federated identity provider. `organizationId` is
 * the `idp` value you expect back on `profile.organizationId`; Okta's
 * authorize endpoint has no parameter for it, so it is not sent. Okta cannot
 * route by email `domain`: a call with only `domain` throws.
 *
 * @param params - The callback URL, the CSRF `state`, a routing selector,
 *   and optionally the PKCE challenge, `nonce`, scopes and login hint.
 * @returns The absolute authorization URL to redirect the browser to.
 * @throws {Error} A tagged config-missing error (503) when `OKTA_CLIENT_ID` or
 *   `OKTA_DOMAIN` is not set, or a configuration error for a malformed one.
 * @throws {TypeError} When `state` is empty; `redirectUri` is not an absolute
 *   http(s) URL; neither `organizationId` nor `connectionId` is set;
 *   `codeChallenge` is not an S256 challenge; `nonce` is blank; or a scope is
 *   invalid.
 */
export const getAuthorizationUrl = (params: OktaAuthorizationUrlParams): string => {
  const clientId = requireClientId()

  // Sent verbatim (never trimmed): the callback must echo exactly the value
  // the app stored, or its `state` comparison fails.
  const state = params.state
  if (!present(state)) {
    throw new TypeError(
      'Okta getAuthorizationUrl() needs a non-empty `state`: generate one per sign-in, ' +
        'store it in the session, and compare it with the `state` query parameter of the callback.',
    )
  }
  const redirectUri = requireRedirectUri(params.redirectUri, 'getAuthorizationUrl()')

  const organization = present(params.organizationId)
  const connection = present(params.connectionId)
  if (!organization && !connection) {
    throw new TypeError(
      present(params.domain)
        ? 'Okta cannot route a sign-in by email `domain`: pass `organizationId` (the Okta org ID ' +
            "00o... or the federated identity provider ID 0oa... that the tenant's users carry as " +
            '`idp`) or `connectionId` (an Okta Identity Provider ID 0oa..., sent as `idp`). Okta ' +
            'can route by domain itself through Identity Provider routing rules and `loginHint`.'
        : 'Okta getAuthorizationUrl() needs a routing selector: pass `organizationId` (the `idp` ' +
            "value the tenant's users carry: the Okta org ID 00o... or a federated identity " +
            'provider ID 0oa...) or `connectionId` (an Okta Identity Provider ID 0oa..., sent as `idp`).',
    )
  }

  const codeChallenge = params.codeChallenge
  if (codeChallenge !== undefined && !isCodeChallenge(codeChallenge)) {
    throw new TypeError(
      'Okta getAuthorizationUrl() `codeChallenge` must be an S256 challenge (43 base64url ' +
        'characters): pass createPkcePair().codeChallenge, never the verifier itself.',
    )
  }
  const nonce = optionalNonce(params.nonce, 'getAuthorizationUrl()')
  const scope = scopeParameter(params.scopes)

  const url = new URL(resolveOktaConfig().authorizeUrl)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', scope)
  url.searchParams.set('state', state)
  if (nonce) url.searchParams.set('nonce', nonce)
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  if (connection) url.searchParams.set('idp', connection)
  const loginHint = present(params.loginHint)
  if (loginHint) url.searchParams.set('login_hint', loginHint)
  return url.toString()
}

/**
 * Exchanges the SSO callback's `code` for the user's verified profile.
 *
 * 1. `POST <base>/oauth2/<authServerId>/v1/token` (form-encoded
 *    `grant_type=authorization_code`, `code`, `redirect_uri` and
 *    `code_verifier`; the client authenticates with HTTP Basic
 *    `OKTA_CLIENT_ID:OKTA_CLIENT_SECRET`).
 * 2. Verifies the returned ID token ({@link verifyIdToken}): RS256 only,
 *    signature against the JWKS, `iss`, `aud`, `exp`, `nbf`, `iat`, `nonce`
 *    and `at_hash`.
 * 3. `GET <base>/oauth2/<authServerId>/v1/userinfo` with the access token
 *    (Okta returns every user claim there, while ID tokens can carry a
 *    subset), and requires its `sub` to equal the ID token's.
 *
 * @param params - The callback's `code`, the `redirectUri` the flow started
 *   with, and the PKCE `codeVerifier` and `nonce` when the flow used them.
 * @returns The normalized profile and Okta's access token.
 * @throws {TypeError} When `code` is empty, `redirectUri` is missing or not
 *   an absolute http(s) URL, `codeVerifier` is malformed, `nonce` is blank, or
 *   the ID token carries a `nonce` but none was passed.
 * @throws {Error} A tagged config-missing error (503) when `OKTA_DOMAIN`,
 *   `OKTA_CLIENT_ID` or `OKTA_CLIENT_SECRET` is not set, or a configuration
 *   error for a malformed one.
 * @throws {OktaApiError} When Okta rejects the code (`code: 'invalid_grant'`
 *   — expired, reused, foreign, or a PKCE mismatch; restart the sign-in),
 *   rejects the credentials (`'invalid_client'`), cannot be reached, returns
 *   an ID token that fails verification (`'invalid_id_token'`), answers
 *   `/userinfo` for another user (`'invalid_userinfo'`), or returns no email
 *   (`'missing_email'`) or `idp` (`'missing_idp'`).
 */
export const exchangeCode = async (params: OktaExchangeCodeParams): Promise<SsoExchangeResult> => {
  const code = present(params.code)
  if (!code) {
    throw new TypeError(
      'Okta exchangeCode() needs the `code` query parameter of the SSO callback. When the ' +
        'callback has `error` instead, the sign-in was cancelled or refused — send the user ' +
        'back to the sign-in page.',
    )
  }
  const redirectUri = requireRedirectUri(params.redirectUri, 'exchangeCode()')
  const codeVerifier = params.codeVerifier
  if (codeVerifier !== undefined && !isCodeVerifier(codeVerifier)) {
    throw new TypeError(
      'Okta exchangeCode() `codeVerifier` must be the 43-128 character verifier whose challenge ' +
        'was sent to getAuthorizationUrl() (createPkcePair().codeVerifier).',
    )
  }
  const nonce = optionalNonce(params.nonce, 'exchangeCode()')
  const clientId = requireClientId()
  const clientSecret = requireClientSecret()
  const config = resolveOktaConfig()

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  })
  if (codeVerifier) form.set('code_verifier', codeVerifier)
  const token = await oktaRequest({
    operation: 'exchangeCode',
    method: 'POST',
    url: config.tokenUrl,
    form,
    authorization: basicAuthorization(clientId, clientSecret),
    expectedErrorCodes: USER_CAUSED_TOKEN_ERRORS,
  })
  const idToken = isRecord(token.body) ? stringOf(token.body, 'id_token') : undefined
  const accessToken = isRecord(token.body) ? stringOf(token.body, 'access_token') : undefined
  if (!idToken || !accessToken) {
    throw invalidResponse(
      'exchangeCode',
      token.status,
      token.body,
      'no id_token and access_token (is the openid scope allowed for the app?)',
    )
  }

  const claims = await verifyIdToken(idToken, { accessToken, ...(nonce ? { nonce } : {}) })

  const userInfo = await oktaRequest({
    operation: 'getUserInfo',
    method: 'GET',
    url: config.userInfoUrl,
    authorization: `Bearer ${accessToken}`,
  })
  if (!isRecord(userInfo.body)) {
    throw invalidResponse('getUserInfo', userInfo.status, userInfo.body)
  }
  if (userInfo.body.sub !== claims.sub) {
    throw failure(
      'getUserInfo',
      'OktaUserInfoMismatch',
      new OktaApiError("Okta /userinfo answered for a different user than the ID token's sub", {
        status: userInfo.status,
        code: 'invalid_userinfo',
      }),
    )
  }

  const result = toSsoProfile(claims, userInfo.body)
  if ('missing' in result) {
    throw result.missing === 'email'
      ? failure(
          'exchangeCode',
          'OktaMissingEmail',
          new OktaApiError(
            'Okta returned no email for the user: request the `email` scope (it is in the ' +
              'default scopes) and allow it for the app on the authorization server.',
            { code: 'missing_email' },
          ),
        )
      : failure(
          'exchangeCode',
          'OktaMissingIdp',
          new OktaApiError(
            'The Okta ID token has no `idp` claim, so the organization of the sign-in is unknown.',
            { code: 'missing_idp' },
          ),
        )
  }
  return { profile: result.profile, accessToken }
}

/**
 * The Okta SSO provider implementing the `@molecule/api-sso` interface.
 * `listConnections` / `getConnection` are not implemented: Okta's Identity
 * Providers API needs an admin API token, not the app's client credentials.
 */
export const provider: SsoProvider = {
  getAuthorizationUrl,
  exchangeCode,
}
