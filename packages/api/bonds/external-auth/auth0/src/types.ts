/**
 * Type definitions for the Auth0 external-auth bond.
 *
 * @module
 */

/**
 * Connection settings for the Auth0 integration.
 *
 * Every field is optional — anything not set explicitly via
 * {@link configureAuth0} falls back to its environment variable, read lazily
 * on each call (never at module load):
 *
 * - `domain`: `AUTH0_DOMAIN`
 * - `audience`: `AUTH0_AUDIENCE`
 * - `clientId`: `AUTH0_CLIENT_ID`
 * - `clientSecret`: `AUTH0_CLIENT_SECRET`
 * - `baseUrl`: `AUTH0_BASE_URL`
 * - `managementAudience`: no environment variable (see the field)
 */
export interface Auth0Settings {
  /**
   * The domain the app's tokens are issued from: the tenant domain (e.g.
   * `dev-abc123.us.auth0.com`), or the custom domain when the frontend logs in
   * through one. A scheme or trailing slash is tolerated and stripped. Tokens
   * must carry the issuer `https://<domain>/`.
   */
  domain?: string

  /**
   * The audience a token must be issued for: the API identifier (Auth0 →
   * Applications → APIs) for access tokens, or the application's client id
   * for ID tokens. When unset, the `aud` claim is not checked.
   */
  audience?: string

  /**
   * Client id of a Machine to Machine application authorized for the Auth0
   * Management API. Only needed for {@link getManagementClient}.
   */
  clientId?: string

  /**
   * The SECRET client secret of that Machine to Machine application.
   * Server-only, never exposed to clients. Check {@link hasManagementApi}
   * before relying on it.
   */
  clientSecret?: string

  /**
   * Where HTTP requests are sent, instead of `https://<domain>` (a credential
   * broker or proxy). The expected token issuer stays `https://<domain>/`.
   */
  baseUrl?: string

  /**
   * The audience requested for Management API tokens. Defaults to
   * `https://<domain>/api/v2/`. Set it when `domain` is a CUSTOM domain:
   * Auth0 requires the default tenant domain here
   * (`https://<tenant>.<region>.auth0.com/api/v2/`).
   */
  managementAudience?: string
}

/**
 * The verified claims of an Auth0 token, as returned by
 * {@link verifyAuth0Token}. The named fields are narrowed to their expected
 * types; `claims` holds the whole payload, including custom claims.
 */
export interface Auth0TokenClaims {
  /** The issuer: always `https://<domain>/`. */
  iss: string
  /** The subject: a user id (`auth0|…`, `google-oauth2|…`), or `<client id>@clients` for a machine token. */
  sub: string
  /** The audiences the token was issued for (a single `aud` string becomes a one-item list). */
  aud: string[]
  /** Expiry, in seconds since the epoch. */
  exp: number
  /** Issue time, in seconds since the epoch, when present. */
  iat?: number
  /** Client id of the application that requested the token (Auth0 token profile). */
  azp?: string
  /** Space-separated scopes granted to the token, when present. */
  scope?: string
  /** RBAC permissions, when the API adds them to its access tokens. */
  permissions?: string[]
  /** The user's email, when the token carries one (ID tokens; access tokens only via an Action). */
  email?: string
  /** Whether Auth0 has verified that email, when the token says so. */
  email_verified?: boolean
  /** The full verified payload, including custom and namespaced claims. */
  claims: Record<string, unknown>
}

/**
 * An Auth0 JSON error body, with every field optional because the wire is not
 * trusted. The Management API answers `{ statusCode, error, message, errorCode }`;
 * the Authentication API (`/oauth/token`) answers `{ error, error_description }`.
 */
export interface Auth0ErrorBody {
  /** HTTP status the Management API repeats in the body. */
  statusCode?: number
  /** Status text (Management API) or OAuth error code such as `access_denied` (Authentication API). */
  error?: string
  /** Human-readable message (Management API). */
  message?: string
  /** Machine-readable Management API error code, e.g. `inexistent_user`. */
  errorCode?: string
  /** Human-readable description (Authentication API). */
  error_description?: string
}

/**
 * Options for one Auth0 Management API request made through
 * {@link Auth0ManagementClient.request}.
 */
export interface Auth0ManagementRequestOptions {
  /** HTTP method. Defaults to `GET`. */
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  /** Query-string parameters; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined>
  /** JSON request body. */
  body?: unknown
}

/**
 * An Auth0 user profile as returned by {@link Auth0ManagementClient.getUser},
 * normalized to camelCase. `raw` holds the Management API's own response.
 */
export interface Auth0ManagementUser {
  /** The Auth0 user id (`auth0|…`): the same value as a verified token's `userId`. */
  userId: string
  /** The user's email address, when the profile has one. */
  email?: string
  /** Whether Auth0 has verified that email. */
  emailVerified?: boolean
  /** The user's display name. */
  name?: string
  /** URL of the user's profile picture. */
  picture?: string
  /** Whether the user is blocked from logging in. */
  blocked?: boolean
  /** The untouched Management API user object (`app_metadata`, `identities`, …). */
  raw: Record<string, unknown>
}

/**
 * The narrow Auth0 Management API client returned by
 * {@link getManagementClient}. Every method exchanges the Machine to Machine
 * credentials for a Management API token first (cached until shortly before
 * it expires) and reads its configuration when called.
 */
export interface Auth0ManagementClient {
  /**
   * Returns a Management API access token, from the cache or a fresh
   * client-credentials exchange (`POST /oauth/token`).
   *
   * @returns The bearer token.
   */
  getAccessToken(): Promise<string>

  /**
   * Sends one authorized request to the Management API.
   *
   * @param path - The path below `/api/v2`, starting with `/` (e.g. `/users`).
   * @param options - Method, query parameters and JSON body.
   * @returns The parsed JSON response, or `undefined` for an empty body.
   */
  request(path: string, options?: Auth0ManagementRequestOptions): Promise<unknown>

  /**
   * Fetches one user profile by id (`GET /api/v2/users/{id}`; needs the
   * `read:users` permission).
   *
   * @param userId - The Auth0 user id, e.g. a verified token's `userId`.
   * @returns The profile, or `null` when no such user exists.
   */
  getUser(userId: string): Promise<Auth0ManagementUser | null>
}
