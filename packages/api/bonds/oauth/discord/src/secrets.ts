/**
 * Discord OAuth secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Discord OAuth bond. */
export const oauthDiscordSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OAUTH_DISCORD_CLIENT_ID',
    description:
      'Discord OAuth client ID — Discord Developer Portal → Applications → OAuth2 → General; add your app origin as a Redirect URI.',
    helpUrl: 'https://discord.com/developers/applications',
    required: true,
    example: '1234567890123456789',
  },
  {
    key: 'OAUTH_DISCORD_CLIENT_SECRET',
    description:
      'Discord OAuth client secret — Shown under OAuth2 → General in the Discord Developer Portal.',
    helpUrl: 'https://discord.com/developers/applications',
    required: true,
  },
]

registerSecrets(oauthDiscordSecretDefinitions)
