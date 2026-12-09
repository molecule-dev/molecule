/**
 * LinkedIn OAuth secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the LinkedIn OAuth bond. */
export const oauthLinkedinSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OAUTH_LINKEDIN_CLIENT_ID',
    description:
      'LinkedIn OAuth Client ID — LinkedIn Developer Portal → Your App → Products → add "Sign In with LinkedIn using OpenID Connect"; copy Client ID from Auth tab and add your app origin to Authorized redirect URLs.',
    helpUrl: 'https://www.linkedin.com/developers/apps',
    required: true,
  },
  {
    key: 'OAUTH_LINKEDIN_CLIENT_SECRET',
    description:
      'LinkedIn OAuth Client Secret — Shown under the Auth tab in the LinkedIn Developer Portal.',
    helpUrl: 'https://www.linkedin.com/developers/apps',
    required: true,
  },
]

registerSecrets(oauthLinkedinSecretDefinitions)
