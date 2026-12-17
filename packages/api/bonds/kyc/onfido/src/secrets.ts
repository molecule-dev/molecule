/**
 * Onfido secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`<Label> — <instructions>`), so a
 * package sharing a key registers a byte-identical definition and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Onfido KYC bond. */
export const kycOnfidoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'ONFIDO_API_TOKEN',
    description:
      'Onfido API token — Onfido Dashboard → Developers → Tokens → generate an API token; use a sandbox token for testing and a live token in production.',
    helpUrl: 'https://documentation.onfido.com/api/latest/#authentication',
    required: true,
    example: '<onfido-api-token>',
  },
  {
    key: 'ONFIDO_WEBHOOK_TOKEN',
    description:
      'Onfido webhook token — Required to verify inbound webhooks. Onfido Dashboard → Developers → Webhooks → add an endpoint for workflow_run.completed (plus check.completed and check.withdrawn for classic checks) and copy its token.',
    helpUrl: 'https://documentation.onfido.com/api/latest/#webhooks',
    required: false,
    example: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  },
  {
    key: 'ONFIDO_WORKFLOW_ID',
    description:
      'Onfido Studio workflow id — Optional (recommended). Onfido Dashboard → Workflows → open a published workflow and copy its id; sessions then get a hosted verification link. Without it, sessions are classic checks.',
    helpUrl: 'https://documentation.onfido.com/api/latest/#workflow-runs',
    required: false,
    example: '00000000-0000-4000-8000-000000000000',
  },
  {
    key: 'ONFIDO_REGION',
    description:
      'Onfido region — Optional. The region your Onfido account is hosted in: eu (default), us or ca.',
    helpUrl: 'https://documentation.onfido.com/api/latest/#regions',
    required: false,
    example: 'eu',
  },
  {
    key: 'ONFIDO_BASE_URL',
    description:
      'Onfido API base URL — Optional. Overrides the region URL (a proxy or test server); include the version path.',
    helpUrl: 'https://documentation.onfido.com/api/latest/#regions',
    required: false,
    example: 'https://api.eu.onfido.com/v3.6',
  },
]

registerSecrets(kycOnfidoSecretDefinitions)
