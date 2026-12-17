/**
 * Brevo secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Brevo email bond. */
export const emailsBrevoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'BREVO_API_KEY',
    description:
      'Brevo API key — Brevo → SMTP & API → API Keys → Generate a new API key (the v3 key starting xkeysib-, not the SMTP key).',
    helpUrl: 'https://app.brevo.com/settings/keys/api',
    required: true,
    example: 'xkeysib-....',
  },
  {
    key: 'BREVO_BASE_URL',
    description:
      'Brevo API base URL — Optional. Only set for a credential broker or a Brevo-compatible endpoint; the default is fine.',
    helpUrl: 'https://developers.brevo.com/reference/sendtransacemail',
    required: false,
    example: 'https://api.brevo.com/v3',
  },
]

registerSecrets(emailsBrevoSecretDefinitions)
