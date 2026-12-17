/**
 * Tests for mapping verified Okta claims onto the `@molecule/api-sso` profile.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { toSsoProfile } from '../normalize.js'
import type { OktaIdTokenClaims } from '../types.js'
import { CLIENT_ID, ISSUER, ORG_ID, USER_ID, userInfoBody } from './helpers.js'

/**
 * Verified ID-token claims.
 * @param overrides - Claims to change or add.
 * @returns The claims.
 */
const claims = (overrides: Partial<OktaIdTokenClaims> = {}): OktaIdTokenClaims => ({
  iss: ISSUER,
  sub: USER_ID,
  aud: CLIENT_ID,
  exp: 2_000_000_000,
  iat: 1_900_000_000,
  idp: ORG_ID,
  ...overrides,
})

describe('@molecule/api-sso-okta toSsoProfile', () => {
  it('maps sub, idp, userinfo names, email and groups', () => {
    const result = toSsoProfile(claims({ amr: ['pwd'] }), userInfoBody())

    expect(result).toEqual({
      profile: {
        id: USER_ID,
        idpId: USER_ID,
        email: 'john.doe@example.com',
        firstName: 'John',
        lastName: 'Doe',
        groups: ['Everyone', 'Admins'],
        connectionId: ORG_ID,
        connectionType: 'oidc',
        organizationId: ORG_ID,
        rawAttributes: { ...claims({ amr: ['pwd'] }), ...userInfoBody() },
      },
    })
  })

  it('maps a federated identity provider as the organization and connection', () => {
    const result = toSsoProfile(claims({ idp: '0oa1federated' }), userInfoBody())

    expect(result).toMatchObject({
      profile: { organizationId: '0oa1federated', connectionId: '0oa1federated' },
    })
  })

  it('falls back to the ID token claims when userinfo lacks them', () => {
    const result = toSsoProfile(
      claims({
        email: 'Token@Example.com',
        given_name: 'Tok',
        family_name: 'En',
        groups: ['FromToken', 3],
      }),
      { sub: USER_ID, email: '  ', given_name: '' },
    )

    expect(result).toMatchObject({
      profile: {
        email: 'token@example.com',
        firstName: 'Tok',
        lastName: 'En',
        groups: ['FromToken'],
      },
    })
  })

  it('leaves out absent names and groups', () => {
    const result = toSsoProfile(claims(), { sub: USER_ID, email: 'a@b.co', groups: 'Admins' })
    if (!('profile' in result)) throw new Error('expected a profile')

    expect(result.profile.email).toBe('a@b.co')
    expect(result.profile).not.toHaveProperty('firstName')
    expect(result.profile).not.toHaveProperty('lastName')
    expect(result.profile).not.toHaveProperty('groups')
  })

  it('reports a missing email, then a missing idp', () => {
    expect(toSsoProfile(claims(), { sub: USER_ID })).toEqual({ missing: 'email' })
    expect(toSsoProfile(claims({ idp: undefined }), userInfoBody())).toEqual({ missing: 'idp' })
    expect(toSsoProfile(claims({ idp: '  ' }), userInfoBody())).toEqual({ missing: 'idp' })
  })
})
