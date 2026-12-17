/**
 * Plivo secret definitions — self-registered at import time so the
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

/** Secret definitions used by the Plivo SMS bond. */
export const smsPlivoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PLIVO_AUTH_ID',
    description: 'Plivo auth ID — Copy the Auth ID from the Overview page of the Plivo console.',
    helpUrl: 'https://cx.plivo.com/dashboard/',
    required: true,
    example: '<plivo-auth-id>',
  },
  {
    key: 'PLIVO_AUTH_TOKEN',
    description:
      'Plivo auth token — Copy the Auth Token from the Overview page of the Plivo console.',
    helpUrl: 'https://cx.plivo.com/dashboard/',
    required: true,
  },
  {
    key: 'PLIVO_FROM_NUMBER',
    description:
      'Plivo from number — Buy an SMS-enabled number in Plivo (Phone Numbers → Buy Number) and use it in E.164 format.',
    helpUrl: 'https://cx.plivo.com/active-phone-numbers/',
    required: true,
    example: '+14155550123',
  },
  {
    key: 'PLIVO_BASE_URL',
    description:
      'Plivo API base URL — Optional. Overrides the Plivo REST API base URL (including /v1), e.g. for a credential broker or a test double.',
    required: false,
    example: 'https://api.plivo.com/v1',
  },
]

registerSecrets(smsPlivoSecretDefinitions)
