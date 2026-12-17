/**
 * Microsoft Teams secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * Every key is optional on its own: a project sends through a Power Automate
 * Workflows webhook (`TEAMS_WEBHOOK_URL`), through Microsoft Graph
 * (`TEAMS_ACCESS_TOKEN`), or both, and only verifies inbound outgoing-webhook
 * requests when it sets `TEAMS_WEBHOOK_SECRET`. The provider raises
 * `configNotConfiguredError` for the exact key a call needs.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Microsoft Teams channel bond. */
export const channelTeamsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TEAMS_WEBHOOK_URL',
    description:
      'Teams Workflows webhook URL — Optional; needed to send to the "webhook" recipient. In Teams, open the channel → ••• → Workflows → "Post to a channel when a webhook request is received", finish the flow, and copy the HTTP POST URL. The URL embeds its own signature, so treat it as a secret.',
    helpUrl:
      'https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498',
    required: false,
    example:
      'https://prod-00.westus.logic.azure.com:443/workflows/.../triggers/manual/paths/invoke?...',
  },
  {
    key: 'TEAMS_ACCESS_TOKEN',
    description:
      'Microsoft Graph access token — Optional; needed to send to a "<teamId>/<channelId>" recipient. A delegated token with the ChannelMessage.Send permission from your Entra app registration (application permissions cannot post channel messages). Delegated tokens expire after about an hour, so production code should pass a token function to createProvider instead.',
    helpUrl: 'https://learn.microsoft.com/en-us/graph/api/channel-post-messages',
    required: false,
    example: 'eyJ0eXAiOiJKV1Qi...',
  },
  {
    key: 'TEAMS_WEBHOOK_SECRET',
    description:
      'Teams outgoing webhook security token — Optional; needed to verify inbound outgoing-webhook requests. In Teams, open the team → Manage team → Apps → Create an outgoing webhook, and copy the base64 security token shown once after you create it.',
    helpUrl:
      'https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook',
    required: false,
    example: 'dGhpcyBpcyBhIGJhc2U2NCBzZWN1cml0eSB0b2tlbg==',
  },
  {
    key: 'TEAMS_BASE_URL',
    description:
      'Microsoft Graph base URL — Override only for a national cloud or a compatible proxy. Defaults to https://graph.microsoft.com/v1.0.',
    helpUrl: 'https://learn.microsoft.com/en-us/graph/deployments',
    required: false,
    example: 'https://graph.microsoft.com/v1.0',
  },
]

registerSecrets(channelTeamsSecretDefinitions)
