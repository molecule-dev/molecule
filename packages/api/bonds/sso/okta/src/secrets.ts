/**
 * Okta SSO secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/**
 * The shape of `OKTA_DOMAIN`: a DNS hostname with at least one dot whose last
 * label starts with a letter (so no IP address, scheme, port, path or
 * credentials). The bond checks the trimmed, lowercased value against it.
 */
export const OKTA_DOMAIN_PATTERN =
  '^(?=.{1,253}$)(?:(?!-)[A-Za-z0-9-]{1,63}(?<!-)\\.)+[A-Za-z][A-Za-z0-9-]{0,62}(?<!-)$'

/**
 * The shape of `OKTA_AUTH_SERVER_ID`: `default` or an Okta authorization
 * server ID (`aus…`) — letters and digits only, since it becomes a URL path
 * segment.
 */
export const OKTA_AUTH_SERVER_ID_PATTERN = '^[A-Za-z0-9]+$'

/** Secret definitions used by the Okta SSO bond. */
export const ssoOktaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OKTA_DOMAIN',
    description:
      'Okta org hostname only, e.g. dev-123456.okta.com or your Okta custom domain — no https://, path, port or credentials. Okta Admin Console → your username menu (top right) → the org URL. Every ID token must be issued by https://<OKTA_DOMAIN>/oauth2/<OKTA_AUTH_SERVER_ID>.',
    helpUrl: 'https://developer.okta.com/docs/guides/find-your-domain/main/',
    required: true,
    pattern: '^(?=.{1,253}$)(?:(?!-)[A-Za-z0-9-]{1,63}(?<!-)\\.)+[A-Za-z][A-Za-z0-9-]{0,62}(?<!-)$',
    example: 'dev-123456.okta.com',
  },
  {
    key: 'OKTA_CLIENT_ID',
    description:
      'Client ID of your Okta OIDC Web app integration — Okta Admin Console → Applications → your app → General → Client Credentials. Public: it appears in the sign-in redirect URL.',
    helpUrl: 'https://developer.okta.com/docs/guides/find-your-app-credentials/main/',
    required: true,
    example: '0oa1b2c3d4e5f6g7h8i9',
  },
  {
    key: 'OKTA_CLIENT_SECRET',
    description:
      'Client secret of the same Okta app integration (client authentication "Client secret", sent as HTTP Basic) — Applications → your app → General → Client Credentials. Authenticates the code exchange. Server-side only: never send it to the browser.',
    helpUrl: 'https://developer.okta.com/docs/guides/find-your-app-credentials/main/',
    required: true,
    example: 'your-okta-client-secret',
  },
  {
    key: 'OKTA_AUTH_SERVER_ID',
    description:
      'Okta custom authorization server ID — Optional, defaults to "default". Security → API → Authorization Servers → the server your app uses (default, or an aus... ID). Letters and digits only.',
    helpUrl: 'https://developer.okta.com/docs/concepts/auth-servers/',
    required: false,
    pattern: '^[A-Za-z0-9]+$',
    default: 'default',
    example: 'default',
  },
  {
    key: 'OKTA_BASE_URL',
    description:
      'Okta base URL — Optional. Replaces https://<OKTA_DOMAIN> as the host the bond talks to and redirects to (your Okta custom domain when the authorization server issues tokens under the okta.com domain, or a local test double; http is accepted only for localhost). /oauth2/<OKTA_AUTH_SERVER_ID>/v1/authorize, /token, /keys and /userinfo are appended. ID tokens are still checked against the OKTA_DOMAIN issuer.',
    helpUrl: 'https://developer.okta.com/docs/guides/custom-url-domain/main/',
    required: false,
    example: 'https://login.example.com',
  },
]

registerSecrets(ssoOktaSecretDefinitions)
