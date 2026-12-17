/**
 * Auth0 secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Auth0 external-auth bond. Only `AUTH0_DOMAIN` is required. */
export const externalAuthAuth0SecretDefinitions: SecretDefinition[] = [
  {
    key: 'AUTH0_DOMAIN',
    description:
      'Auth0 domain — Auth0 Dashboard → Applications → your application → Settings → Domain. Use the custom domain instead when the app logs in through one.',
    helpUrl: 'https://auth0.com/docs/get-started/applications/application-settings',
    required: true,
    example: 'dev-abc123.us.auth0.com',
  },
  {
    key: 'AUTH0_AUDIENCE',
    description:
      'Auth0 API audience — Optional, recommended in production. Auth0 Dashboard → Applications → APIs → your API → Identifier. When set, a token issued for any other audience is rejected.',
    helpUrl: 'https://auth0.com/docs/get-started/apis/api-settings',
    required: false,
    example: 'https://api.example.com',
  },
  {
    key: 'AUTH0_CLIENT_ID',
    description:
      'Auth0 Management API client ID — Optional. Client ID of a Machine to Machine application authorized for the Auth0 Management API; only needed to call the Management API.',
    helpUrl: 'https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens',
    required: false,
    example: 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345',
  },
  {
    key: 'AUTH0_CLIENT_SECRET',
    description:
      'Auth0 Management API client secret — Optional. Client Secret of the same Machine to Machine application; only needed to call the Management API.',
    helpUrl: 'https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens',
    required: false,
    example: 'a1B2c3D4....',
  },
  {
    key: 'AUTH0_BASE_URL',
    description:
      'Auth0 base URL — Optional. Sends requests to this URL instead of https://<AUTH0_DOMAIN> (a credential broker or proxy). The expected token issuer does not change.',
    helpUrl: 'https://auth0.com/docs/customize/custom-domains',
    required: false,
    example: 'https://auth0-proxy.example.com',
  },
]

registerSecrets(externalAuthAuth0SecretDefinitions)
