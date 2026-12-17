/**
 * Linear secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Linear project management bond. */
export const projectManagementLinearSecretDefinitions: SecretDefinition[] = [
  {
    key: 'LINEAR_API_KEY',
    description:
      'Linear API key — Linear → Settings → Security & access → Personal API keys → New API key (starts with lin_api_), sent as-is. An OAuth access token works too: set it as lin_oauth_… or "Bearer <token>" and it is sent as a Bearer token. Server-side only: never send it to the browser.',
    helpUrl: 'https://linear.app/developers/graphql#authentication',
    required: true,
    example: 'lin_api_...',
  },
  {
    key: 'LINEAR_WEBHOOK_SECRET',
    description:
      'Linear webhook signing secret — Optional. Only needed to verify webhooks with verifyWebhookSignature(); shown on the webhook’s page in Linear → Settings → API → Webhooks. Server-side only.',
    helpUrl: 'https://linear.app/developers/webhooks#securing-webhooks',
    required: false,
    example: 'lin_wh_...',
  },
  {
    key: 'LINEAR_BASE_URL',
    description:
      'Linear GraphQL endpoint — Optional. The FULL endpoint URL that replaces https://api.linear.app/graphql (an egress proxy or a test double). Must be https, except on localhost.',
    helpUrl: 'https://linear.app/developers/graphql',
    required: false,
    example: 'https://api.linear.app/graphql',
  },
]

registerSecrets(projectManagementLinearSecretDefinitions)
