/**
 * Trigger.dev secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Trigger.dev workflow bond. */
export const workflowTriggerDevSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TRIGGER_SECRET_KEY',
    description:
      'Trigger.dev secret key — Trigger.dev dashboard → your project → API keys; copy the secret key of the environment (dev, staging or prod) your tasks are deployed to.',
    helpUrl: 'https://cloud.trigger.dev/_/apikeys',
    required: true,
    example: 'tr_dev_....',
  },
  {
    key: 'TRIGGER_API_URL',
    description:
      'Trigger.dev API URL — Optional. The origin of a self-hosted Trigger.dev instance; leave it unset to use Trigger.dev Cloud (https://api.trigger.dev).',
    helpUrl: 'https://trigger.dev/docs/self-hosting/overview',
    required: false,
    example: 'https://trigger.example.com',
  },
]

registerSecrets(workflowTriggerDevSecretDefinitions)
