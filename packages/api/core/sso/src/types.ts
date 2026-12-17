/**
 * Type definitions for the enterprise SSO (SAML / OIDC) core interface.
 *
 * @module
 */

/**
 * The protocol an enterprise SSO connection speaks with the customer's
 * identity provider. Bonds map their vendor's connection types onto these two
 * values (for example WorkOS `OktaSAML` → `'saml'`, `GenericOIDC` → `'oidc'`).
 */
export type SsoConnectionType = 'saml' | 'oidc'

/**
 * Parameters for building the URL that starts an SSO sign-in.
 *
 * At least one routing selector — `organizationId`, `connectionId` or
 * `domain` — must be set so the provider knows which customer's identity
 * provider to send the user to. Bonds throw when none is set.
 */
export interface SsoAuthorizationUrlParams {
  /**
   * The absolute URL of YOUR callback route that receives `?code=…&state=…`
   * after the user signs in at their identity provider (e.g.
   * `'https://app.example.com/auth/sso/callback'`). It must exactly match a
   * redirect URI allowed in the SSO provider's dashboard.
   */
  redirectUri: string
  /**
   * An unguessable, single-use value (e.g. `randomBytes(32).toString('hex')`)
   * that you store in the user's session before redirecting and compare with
   * the `state` query parameter on the callback. It is the CSRF protection of
   * the flow: never reuse it, never leave it empty (bonds and
   * `getAuthorizationUrl()` throw on an empty `state`), and reject a callback
   * whose `state` does not equal the stored one.
   */
  state: string
  /**
   * The SSO provider's ID of the customer organization the user signs in to
   * (e.g. WorkOS `org_…`). The preferred selector: it routes to whichever
   * connection that organization has active.
   */
  organizationId?: string
  /**
   * The SSO provider's ID of one specific connection (e.g. WorkOS `conn_…`).
   */
  connectionId?: string
  /**
   * An email domain (e.g. `'acme.com'`) the provider maps to a connection.
   * Some providers have deprecated domain routing — prefer `organizationId`.
   */
  domain?: string
  /**
   * The user's email address, pre-filled on the identity provider's sign-in
   * page where it supports a hint. Never used for routing or trust.
   */
  loginHint?: string
}

/**
 * The signed-in user's profile, as asserted by their organization's
 * identity provider and normalized by the bond.
 */
export interface SsoProfile {
  /**
   * The SSO provider's stable ID for this user on this connection (e.g.
   * WorkOS `prof_…`). Key your account link on `id` (or on `idpId` together
   * with `connectionId`) — never on `email` alone.
   */
  id: string
  /**
   * The user's ID inside the customer's identity provider (Okta, Entra ID,
   * Google Workspace, …).
   */
  idpId: string
  /**
   * The user's email address as the identity provider asserted it, trimmed
   * and lowercased by the bond so it compares directly with stored emails.
   * Trust it only for users of `organizationId` — an identity provider can
   * assert ANY address, so never link a profile to an existing account by
   * email unless that account belongs to the same organization.
   */
  email: string
  /** The user's first name, when the identity provider sends one. */
  firstName?: string
  /** The user's last name, when the identity provider sends one. */
  lastName?: string
  /**
   * The group names the identity provider asserted for the user, when the
   * connection is configured to send groups. Absent when it sends none: then
   * decide the user's role from your own data, and never grant elevated
   * access because the field is missing.
   */
  groups?: string[]
  /** The ID of the connection the user signed in through. */
  connectionId: string
  /** The protocol of that connection. */
  connectionType: SsoConnectionType
  /**
   * The ID of the organization the connection belongs to. ALWAYS compare it
   * with the organization the user meant to sign in to (the one you started
   * the flow for) before creating a session: without that check, a user of
   * any other organization connected to your SSO provider can sign in to
   * this one.
   */
  organizationId?: string
  /**
   * The unmodified attributes the identity provider sent (SAML assertion
   * attributes or OIDC claims), for custom mappings. Untrusted input: validate
   * anything you read from it.
   */
  rawAttributes?: Record<string, unknown>
}

/**
 * The result of exchanging an SSO callback's authorization code.
 */
export interface SsoExchangeResult {
  /** The signed-in user's normalized profile. */
  profile: SsoProfile
  /**
   * The SSO provider's access token for this sign-in, when it issues one.
   * It is NOT your app's session: create your own session (JWT, cookie)
   * after checking `profile.organizationId`, and never send this token to
   * the browser.
   */
  accessToken?: string
}

/**
 * An enterprise SSO connection — one customer organization's link to its
 * identity provider.
 */
export interface SsoConnection {
  /** The SSO provider's connection ID (e.g. WorkOS `conn_…`). */
  id: string
  /** The display name set in the SSO provider's dashboard. */
  name: string
  /** The protocol the connection speaks. */
  connectionType: SsoConnectionType
  /**
   * The connection's lifecycle state. Only `'active'` connections can sign
   * users in; `'draft'` and `'validating'` are still being set up, and
   * `'inactive'` ones are switched off.
   */
  state: 'active' | 'inactive' | 'draft' | 'validating'
  /** The ID of the organization the connection belongs to, when it has one. */
  organizationId?: string
  /** The email domains routed to this connection, when any are set. */
  domains?: string[]
}

/**
 * Enterprise SSO provider interface. Each bond (WorkOS, …) implements it
 * against its vendor's SSO API.
 */
export interface SsoProvider {
  /**
   * Builds the URL to redirect the user's browser to so they sign in at
   * their organization's identity provider. Synchronous: no network call.
   *
   * Throws when the provider's client ID is not configured, when `state` or
   * `redirectUri` is empty, or when no routing selector (`organizationId`,
   * `connectionId`, `domain`) is set.
   */
  getAuthorizationUrl(params: SsoAuthorizationUrlParams): string

  /**
   * Exchanges the `code` query parameter of the SSO callback for the user's
   * profile. Call it only after the callback's `state` matched the one you
   * stored. A code is single-use and expires within minutes; an expired,
   * reused or foreign code rejects with the bond's API error.
   */
  exchangeCode(params: { code: string; redirectUri?: string }): Promise<SsoExchangeResult>

  /**
   * Lists SSO connections, optionally filtered by organization or email
   * domain. Without `limit` the bond returns every matching connection
   * (paging through the vendor's API); with `limit` it returns at most that
   * many.
   */
  listConnections?(params?: {
    organizationId?: string
    domain?: string
    limit?: number
  }): Promise<SsoConnection[]>

  /**
   * Fetches one SSO connection by ID. Resolves `null` when no connection has
   * that ID.
   */
  getConnection?(connectionId: string): Promise<SsoConnection | null>
}
