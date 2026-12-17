/**
 * Types for the Okta SSO bond: the Okta-specific extensions of the
 * `@molecule/api-sso` parameters (PKCE, `nonce`, scopes) and the verified
 * ID-token claims.
 *
 * @module
 */

import type { SsoAuthorizationUrlParams } from '@molecule/api-sso'

/**
 * Parameters for the Okta authorization URL: the core's parameters plus
 * Okta's PKCE, `nonce` and scope options.
 */
export interface OktaAuthorizationUrlParams extends SsoAuthorizationUrlParams {
  /**
   * The PKCE S256 code challenge (`createPkcePair().codeChallenge`). Store
   * the matching `codeVerifier` server-side next to `state` and pass it to
   * `exchangeCode()`. Sent as `code_challenge` with
   * `code_challenge_method=S256`.
   */
  codeChallenge?: string
  /**
   * A single-use random value (`createNonce()`) Okta copies into the ID
   * token. Store it next to `state` and pass it to `exchangeCode()`, which
   * rejects an ID token whose `nonce` differs.
   */
  nonce?: string
  /**
   * The OAuth scopes to request. Defaults to `['openid', 'profile',
   * 'email']`; `openid` is always added. `email` is needed for the profile's
   * email.
   */
  scopes?: readonly string[]
}

/**
 * Parameters for the Okta code exchange: the core's parameters plus the PKCE
 * verifier and `nonce` the sign-in was started with.
 */
export interface OktaExchangeCodeParams {
  /** The `code` query parameter of the SSO callback. */
  code: string
  /**
   * The `redirectUri` the sign-in was started with — REQUIRED by Okta's token
   * endpoint (the exchange throws a `TypeError` without it).
   */
  redirectUri?: string
  /** The PKCE `codeVerifier` whose challenge was sent to `getAuthorizationUrl()`. */
  codeVerifier?: string
  /**
   * The `nonce` sent to `getAuthorizationUrl()`. Required when the sign-in
   * was started with one: the exchange throws a `TypeError` when the ID token
   * carries a `nonce` and none is passed here.
   */
  nonce?: string
}

/** A PKCE pair (RFC 7636, S256). */
export interface OktaPkcePair {
  /** The secret verifier: keep it server-side and pass it to `exchangeCode()`. */
  codeVerifier: string
  /** `BASE64URL(SHA-256(codeVerifier))`: pass it to `getAuthorizationUrl()`. */
  codeChallenge: string
}

/**
 * The claims of a verified Okta ID token. The listed claims were checked;
 * every other claim the authorization server sent is kept as-is.
 */
export interface OktaIdTokenClaims {
  /** The issuer — equal to `https://<OKTA_DOMAIN>/oauth2/<OKTA_AUTH_SERVER_ID>`. */
  iss: string
  /** The Okta user ID (`00u…`). */
  sub: string
  /** The audience — contains `OKTA_CLIENT_ID`. */
  aud: string | string[]
  /** Expiry, in seconds since the epoch. */
  exp: number
  /** Issue time, in seconds since the epoch. */
  iat: number
  /**
   * The Okta org ID (`00o…`) when the user signed in with an Okta account, or
   * the ID of the federated identity provider (`0oa…`) that authenticated
   * them.
   */
  idp?: string
  /** The `nonce` sent to `/authorize`, when one was. */
  nonce?: string
  /** Every other claim. */
  [claim: string]: unknown
}

/**
 * Options for {@link verifyIdToken}.
 */
export interface VerifyIdTokenOptions {
  /**
   * The `nonce` the sign-in was started with. When set, the token's `nonce`
   * must equal it; when unset, a token that carries a `nonce` throws a
   * `TypeError` (the caller forgot to pass it).
   */
  nonce?: string
  /** The access token issued with the ID token; checked against `at_hash` when present. */
  accessToken?: string
  /** The current time in milliseconds since the epoch; injectable for tests. */
  now?: number
}
