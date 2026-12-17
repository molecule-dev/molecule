/**
 * Type definitions for the Clerk external-auth bond.
 *
 * @module
 */

/**
 * Settings of the Clerk integration.
 *
 * Every field is optional. Anything not set through {@link configureClerk} falls back to the
 * environment, which is read on each call (never at module load):
 *
 * - `secretKey`: `CLERK_SECRET_KEY`
 * - `publishableKey`: `CLERK_PUBLISHABLE_KEY` ?? `VITE_CLERK_PUBLISHABLE_KEY` ??
 *   `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`
 * - `jwksUrl`: `CLERK_JWKS_URL`
 * - `baseUrl`: `CLERK_BASE_URL`
 *
 * `issuer`, `authorizedParties`, `clockSkewSeconds` and `acceptPendingSessions` have no
 * environment variable: set them with {@link configureClerk}.
 */
export interface ClerkSettings {
  /**
   * The SECRET key (`sk_test_...` / `sk_live_...`). Server-only. Enables the Backend API: user
   * lookup (so `verifyUserToken()` can return an email) and user management. Not needed to verify
   * a token when a publishable key or JWKS URL is set; check {@link hasSecretKey} before relying
   * on it.
   */
  secretKey?: string

  /**
   * The PUBLIC publishable key (`pk_test_...` / `pk_live_...`), the same one the app's frontend
   * ships. It names the instance's Frontend API, which is where the JWKS is fetched from and what
   * a token's `iss` claim must equal. Enough to verify session tokens.
   */
  publishableKey?: string

  /**
   * The JWKS URL to fetch signing keys from: the Frontend API URL followed by
   * `/.well-known/jwks.json`. Must be `https://` (`http://` is accepted for localhost and
   * private-network hosts only). Set
   * it to verify tokens without a publishable key, or to fetch the keys from somewhere other than
   * the Frontend API the publishable key names (a proxy).
   */
  jwksUrl?: string

  /**
   * The Backend API base URL, version path included. Defaults to `https://api.clerk.com/v1`. The
   * secret key is sent to it, so it must be `https://` (`http://` is accepted for localhost and
   * private-network hosts only).
   */
  baseUrl?: string

  /**
   * The exact `iss` claim a token must carry. When unset, it is the Frontend API URL the
   * publishable key names (Clerk issues tokens as that URL, also behind a proxy), else the URL a
   * `/.well-known/jwks.json` JWKS URL sits under. With only a secret key, `iss` is not matched.
   */
  issuer?: string

  /**
   * The origins allowed to mint tokens for this API, e.g. `['https://app.example.com']`. When set,
   * a token is accepted only if its `azp` claim is one of them; a token without `azp` is rejected
   * too. When unset, `azp` is not checked, which leaves the API open to a token minted for another
   * origin of the same Clerk instance: set it in production.
   */
  authorizedParties?: string[]

  /**
   * The clock difference tolerated when checking `exp`, `nbf` and `iat`, in seconds. Defaults to 5.
   */
  clockSkewSeconds?: number

  /**
   * Accept a session whose `sts` claim is `pending` (the user still has a required task open, such
   * as choosing an Organization). Defaults to `false`: a pending session is treated as signed out,
   * as Clerk's SDKs do.
   */
  acceptPendingSessions?: boolean
}

/**
 * A verified Clerk session token, as {@link verifySessionToken} returns it. Every field comes from
 * the token after its signature and claims were checked.
 */
export interface ClerkSession {
  /**
   * The Clerk user id (`sub`), e.g. `user_2NNEqL2nrIRdJ194ndJqAHwEfxC`.
   */
  userId: string

  /**
   * The Clerk session id (`sid`), e.g. `sess_...`. Absent on a token made from a JWT template.
   */
  sessionId?: string

  /**
   * The `email` claim. Clerk's default session token has NO email: the claim exists only when the
   * instance adds it under Sessions → Customize session token.
   */
  email?: string

  /**
   * The active Organization's id: `o.id` on a version 2 token, `org_id` on a version 1 token.
   */
  organizationId?: string

  /**
   * The issuer (`iss`): the instance's Frontend API URL.
   */
  issuer: string

  /**
   * The origin the token was minted for (`azp`). Absent when the request that minted it sent no
   * `Origin` header, as native apps do.
   */
  authorizedParty?: string

  /**
   * When the token expires (`exp`), in seconds since the Unix epoch.
   */
  expiresAt: number

  /**
   * Every claim of the verified token, custom session claims included.
   */
  claims: Record<string, unknown>
}

/**
 * One email address of a Clerk user.
 */
export interface ClerkEmailAddress {
  /**
   * The email address object's id, e.g. `idn_...`.
   */
  id: string

  /**
   * The address itself.
   */
  emailAddress: string

  /**
   * Whether Clerk reports the address as verified.
   */
  verified: boolean
}

/**
 * A Clerk user, narrowed from the Backend API's user object to the fields this bond reads.
 */
export interface ClerkUser {
  /**
   * The Clerk user id, e.g. `user_2NNEqL2nrIRdJ194ndJqAHwEfxC`.
   */
  id: string

  /**
   * The user's primary email address, when one is set.
   */
  email?: string

  /**
   * Whether Clerk reports the primary email address as verified.
   */
  emailVerified: boolean

  /**
   * Every email address on the user.
   */
  emailAddresses: ClerkEmailAddress[]

  /**
   * The username, when the instance uses usernames.
   */
  username?: string

  /**
   * The first name.
   */
  firstName?: string

  /**
   * The last name.
   */
  lastName?: string

  /**
   * The profile image URL.
   */
  imageUrl?: string

  /**
   * The id of the user in an external system, when one was set.
   */
  externalId?: string

  /**
   * Whether the user is banned: all their sessions are revoked and they cannot sign in.
   */
  banned: boolean

  /**
   * Whether the user is locked out of signing in.
   */
  locked: boolean

  /**
   * Metadata the frontend can read and only the backend can write.
   */
  publicMetadata: Record<string, unknown>

  /**
   * Metadata only the backend can read or write.
   */
  privateMetadata: Record<string, unknown>

  /**
   * Metadata the frontend can read AND write: never trust it for access decisions.
   */
  unsafeMetadata: Record<string, unknown>

  /**
   * When the user was created, as Clerk reports it (Unix time in milliseconds).
   */
  createdAt?: number

  /**
   * When the user was last updated, as Clerk reports it (Unix time in milliseconds).
   */
  updatedAt?: number

  /**
   * When the user last signed in, as Clerk reports it (Unix time in milliseconds).
   */
  lastSignInAt?: number
}

/**
 * Filters and paging for {@link listUsers}.
 */
export interface ClerkListUsersParams {
  /**
   * Return the users with these email addresses (up to 100).
   */
  emailAddress?: string[]

  /**
   * Return the users with these Clerk user ids (up to 100).
   */
  userId?: string[]

  /**
   * Return the users with these external ids (up to 100).
   */
  externalId?: string[]

  /**
   * Return the users matching this text in their email address, phone number, username, name or id.
   */
  query?: string

  /**
   * How many users to return: 1 to 500, 10 when unset.
   */
  limit?: number

  /**
   * How many users to skip before the first one returned.
   */
  offset?: number

  /**
   * The ordering, a field name prefixed with `+` or `-`. Defaults to `-created_at`.
   */
  orderBy?: string
}

/**
 * The metadata {@link updateUserMetadata} merges into a user. Each object is deep-merged into the
 * stored value; a key set to `null` is removed.
 */
export interface ClerkUserMetadataUpdate {
  /**
   * Merged into the metadata the frontend can read and only the backend can write.
   */
  publicMetadata?: Record<string, unknown>

  /**
   * Merged into the metadata only the backend can read or write.
   */
  privateMetadata?: Record<string, unknown>

  /**
   * Merged into the metadata the frontend can read and write.
   */
  unsafeMetadata?: Record<string, unknown>
}

/**
 * The HTTP methods {@link clerkRequest} sends.
 */
export type ClerkHttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

/**
 * The query string and body of a {@link clerkRequest} call.
 */
export interface ClerkRequestOptions {
  /**
   * Query parameters, by the Backend API's own (snake_case) names. An array is sent as a repeated
   * parameter; an `undefined` value is left out.
   */
  query?: Record<string, string | number | boolean | string[] | undefined>

  /**
   * The request body, sent as JSON, with the Backend API's own (snake_case) field names.
   */
  body?: unknown
}

/**
 * One entry of a Backend API error response, with the wire's own field names. Every field is
 * optional because the wire is not trusted.
 */
export interface ClerkErrorDetail {
  /**
   * The machine-readable error code, e.g. `resource_not_found`, `authentication_invalid`.
   */
  code?: string

  /**
   * The short error message.
   */
  message?: string

  /**
   * The detailed error message.
   */
  long_message?: string
}

/**
 * The Backend API's JSON error body (`{ errors, clerk_trace_id }`), with the wire's own field
 * names.
 */
export interface ClerkErrorBody {
  /**
   * The errors Clerk reported for the request.
   */
  errors: ClerkErrorDetail[]

  /**
   * The id to quote to Clerk support for this request.
   */
  clerk_trace_id?: string
}
