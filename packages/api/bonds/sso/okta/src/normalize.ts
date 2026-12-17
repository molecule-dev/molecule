/**
 * Maps verified Okta claims (ID token + `/userinfo`) onto the
 * `@molecule/api-sso` profile.
 *
 * @module
 */

import type { SsoProfile } from '@molecule/api-sso'

import { stringOf } from './client.js'
import type { OktaIdTokenClaims } from './types.js'

/** The outcome of {@link toSsoProfile}: the profile, or the claim it could not find. */
export type OktaProfileResult = { profile: SsoProfile } | { missing: 'email' | 'idp' }

/**
 * Normalizes the claims of one Okta sign-in.
 *
 * - `id` and `idpId` are the Okta user ID (`sub`).
 * - `organizationId` and `connectionId` are the ID token's `idp`: the Okta
 *   org ID (`00o…`) for users who signed in with an Okta account, or the
 *   federated identity provider's ID (`0oa…`).
 * - `connectionType` is `'oidc'` (the protocol between the app and Okta).
 * - `email`, `firstName` (`given_name`), `lastName` (`family_name`) and
 *   `groups` come from `/userinfo`, falling back to the ID token; `email` is
 *   trimmed and lowercased; `groups` keeps only strings.
 * - `rawAttributes` is every ID-token claim overlaid with every `/userinfo`
 *   claim.
 *
 * @param claims - The verified ID-token claims.
 * @param userInfo - The `/userinfo` response (its `sub` already matched).
 * @returns The profile, or the name of the missing required claim.
 */
export const toSsoProfile = (
  claims: OktaIdTokenClaims,
  userInfo: Record<string, unknown>,
): OktaProfileResult => {
  const read = (key: string): string | undefined =>
    stringOf(userInfo, key)?.trim() || stringOf(claims, key)?.trim() || undefined

  const email = read('email')?.toLowerCase()
  if (!email) return { missing: 'email' }
  const idp = claims.idp?.trim()
  if (!idp) return { missing: 'idp' }

  const firstName = read('given_name')
  const lastName = read('family_name')
  const rawGroups = Array.isArray(userInfo.groups) ? userInfo.groups : claims.groups
  const groups = Array.isArray(rawGroups)
    ? rawGroups.filter((group): group is string => typeof group === 'string')
    : undefined

  return {
    profile: {
      id: claims.sub,
      idpId: claims.sub,
      email,
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(groups ? { groups } : {}),
      connectionId: idp,
      connectionType: 'oidc',
      organizationId: idp,
      rawAttributes: { ...claims, ...userInfo },
    },
  }
}
