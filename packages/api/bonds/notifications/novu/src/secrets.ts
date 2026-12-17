/**
 * Novu notifications secret definitions — self-registered at import time
 * so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`"<Label> — <instructions>"`, plus
 * `helpUrl` and `example`), so packages sharing a key register
 * byte-identical definitions and registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Novu notifications bond. */
export const notificationsNovuSecretDefinitions: SecretDefinition[] = [
  {
    key: 'NOVU_API_KEY',
    description:
      'Novu API key — Novu dashboard → API Keys, then copy the secret key of the environment (Development or Production) the workflows live in.',
    helpUrl: 'https://dashboard.novu.co',
    required: true,
    example: '3f9c2a7e1b4d6f8a0c2e4b6d8f0a1c3e',
  },
  {
    key: 'NOVU_BASE_URL',
    description:
      'Novu API base URL — Optional. Leave unset for Novu Cloud (US); set https://eu.api.novu.co for the EU region, or the URL of a self-hosted Novu API.',
    helpUrl: 'https://docs.novu.co',
    required: false,
    example: 'https://eu.api.novu.co',
  },
  {
    key: 'NOVU_WORKFLOW_ID',
    description:
      'Novu workflow ID — Optional. The workflow identifier send() triggers when a notification names none; copy it from Novu dashboard → Workflows.',
    helpUrl: 'https://dashboard.novu.co',
    required: false,
    example: 'ops-alert',
  },
  {
    key: 'NOVU_SUBSCRIBER_ID',
    description:
      'Novu subscriber ID — Optional. The subscriber send() notifies when a notification names no recipient, such as an ops or on-call subscriber created in Novu dashboard → Subscribers.',
    helpUrl: 'https://dashboard.novu.co',
    required: false,
    example: 'ops-team',
  },
]

registerSecrets(notificationsNovuSecretDefinitions)
