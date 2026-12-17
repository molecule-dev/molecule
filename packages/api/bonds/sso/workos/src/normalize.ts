/**
 * Maps WorkOS's wire objects (profile, connection) onto the
 * `@molecule/api-sso` types.
 *
 * @module
 */

import type {
  SsoConnection,
  SsoConnectionType,
  SsoExchangeResult,
  SsoProfile,
} from '@molecule/api-sso'

import { isRecord, stringOf } from './client.js'

/**
 * Maps a WorkOS `connection_type` onto the core's protocol.
 *
 * Every type ending in `SAML` (`OktaSAML`, `GenericSAML`, `AzureSAML`,
 * `ADFSSAML`, …) is `'saml'`. Everything else is `'oidc'`: the OIDC types
 * (`GenericOIDC`, `OktaOIDC`, `EntraIdOIDC`, `AdpOidc`, …) and WorkOS's
 * other redirect/token types (`GoogleOAuth`, `MicrosoftOAuth`,
 * `GitHubOAuth`, `MagicLink`, `TestIdp`, `Pending`, …).
 *
 * @param workosType - WorkOS's `connection_type`.
 * @returns `'saml'` or `'oidc'`.
 */
export const toSsoConnectionType = (workosType: unknown): SsoConnectionType =>
  typeof workosType === 'string' && /saml$/i.test(workosType.trim()) ? 'saml' : 'oidc'

/** WorkOS connection states → core states. */
const CONNECTION_STATES: ReadonlyMap<string, SsoConnection['state']> = new Map([
  ['active', 'active'],
  ['inactive', 'inactive'],
  ['draft', 'draft'],
  ['validating', 'validating'],
  // WorkOS: the connection exists but its type is not chosen yet — still being set up.
  ['requires_type', 'draft'],
  // WorkOS: the connection is being removed — it can no longer sign users in.
  ['deleting', 'inactive'],
])

/**
 * Maps a WorkOS connection `state` onto the core's states. `requires_type`
 * becomes `'draft'`; `deleting` and any state this bond does not know become
 * `'inactive'`, so an unknown state is never reported as usable.
 *
 * @param workosState - WorkOS's `state`.
 * @returns The core state.
 */
export const toSsoConnectionState = (workosState: unknown): SsoConnection['state'] =>
  (typeof workosState === 'string' ? CONNECTION_STATES.get(workosState) : undefined) ?? 'inactive'

/**
 * Normalizes a WorkOS profile object.
 *
 * Requires `id`, `email` and `connection_id`; `email` is trimmed and
 * lowercased. `idp_id` falls back to `''` when WorkOS omits it. `null` /
 * empty optional fields are left out.
 *
 * @param raw - The `profile` object of a `POST /sso/token` response.
 * @returns The core profile, or `undefined` when a required field is missing.
 */
export const toSsoProfile = (raw: unknown): SsoProfile | undefined => {
  if (!isRecord(raw)) return undefined
  const id = stringOf(raw, 'id')
  const email = stringOf(raw, 'email')?.trim().toLowerCase()
  const connectionId = stringOf(raw, 'connection_id')
  if (!id || !email || !connectionId) return undefined

  const firstName = stringOf(raw, 'first_name')
  const lastName = stringOf(raw, 'last_name')
  const organizationId = stringOf(raw, 'organization_id')
  const groups = Array.isArray(raw.groups)
    ? raw.groups.filter((group): group is string => typeof group === 'string')
    : undefined
  const rawAttributes = isRecord(raw.raw_attributes) ? raw.raw_attributes : undefined

  return {
    id,
    idpId: stringOf(raw, 'idp_id') ?? '',
    email,
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(groups ? { groups } : {}),
    connectionId,
    connectionType: toSsoConnectionType(raw.connection_type),
    ...(organizationId ? { organizationId } : {}),
    ...(rawAttributes ? { rawAttributes } : {}),
  }
}

/**
 * Normalizes a `POST /sso/token` response body.
 *
 * @param body - The parsed response body (`{ access_token, profile, … }`).
 * @returns The exchange result, or `undefined` when the profile is unreadable.
 */
export const toSsoExchangeResult = (body: unknown): SsoExchangeResult | undefined => {
  if (!isRecord(body)) return undefined
  const profile = toSsoProfile(body.profile)
  if (!profile) return undefined
  const accessToken = stringOf(body, 'access_token')
  return { profile, ...(accessToken ? { accessToken } : {}) }
}

/**
 * Normalizes a WorkOS connection object.
 *
 * Requires `id`; a missing `name` becomes `''`. `domains` (WorkOS sends
 * `{ id, object, domain }` objects) become plain domain strings.
 *
 * @param raw - A connection object from `GET /connections` or `GET /connections/{id}`.
 * @returns The core connection, or `undefined` when `id` is missing.
 */
export const toSsoConnection = (raw: unknown): SsoConnection | undefined => {
  if (!isRecord(raw)) return undefined
  const id = stringOf(raw, 'id')
  if (!id) return undefined

  const organizationId = stringOf(raw, 'organization_id')
  const domains = Array.isArray(raw.domains)
    ? raw.domains
        .map((entry): string | undefined =>
          typeof entry === 'string'
            ? entry
            : isRecord(entry)
              ? stringOf(entry, 'domain')
              : undefined,
        )
        .filter((domain): domain is string => typeof domain === 'string' && domain !== '')
    : undefined

  return {
    id,
    name: typeof raw.name === 'string' ? raw.name : '',
    connectionType: toSsoConnectionType(raw.connection_type),
    state: toSsoConnectionState(raw.state),
    ...(organizationId ? { organizationId } : {}),
    ...(domains ? { domains } : {}),
  }
}
