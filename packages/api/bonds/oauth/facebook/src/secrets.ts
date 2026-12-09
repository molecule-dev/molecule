/**
 * Facebook OAuth secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Facebook OAuth bond. */
export const oauthFacebookSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OAUTH_FACEBOOK_CLIENT_ID',
    description:
      'Facebook App ID — Meta for Developers → Your App → App Settings → Basic; add your app origin under Facebook Login → Settings → Valid OAuth Redirect URIs.',
    helpUrl: 'https://developers.facebook.com/apps/',
    required: true,
    example: '123456789012345',
  },
  {
    key: 'OAUTH_FACEBOOK_CLIENT_SECRET',
    description: 'Facebook App Secret — Shown under App Settings → Basic in Meta for Developers.',
    helpUrl: 'https://developers.facebook.com/apps/',
    required: true,
  },
]

registerSecrets(oauthFacebookSecretDefinitions)
