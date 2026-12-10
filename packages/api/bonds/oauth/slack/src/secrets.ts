/**
 * Slack OAuth secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Slack OAuth bond. */
export const oauthSlackSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OAUTH_SLACK_CLIENT_ID',
    description:
      'Slack OAuth client ID — Slack API Apps → Basic Information → App Credentials; add your app origin under OAuth & Permissions → Redirect URLs and enable Public Distribution.',
    helpUrl: 'https://api.slack.com/apps',
    required: true,
    example: '123456789012.3456789012345',
  },
  {
    key: 'OAUTH_SLACK_CLIENT_SECRET',
    description:
      'Slack OAuth client secret — Shown under Basic Information → App Credentials in Slack API Apps.',
    helpUrl: 'https://api.slack.com/apps',
    required: true,
  },
]

registerSecrets(oauthSlackSecretDefinitions)
