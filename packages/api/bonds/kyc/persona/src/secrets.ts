/**
 * Persona secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`"<Label> — <instructions>"`, setup URL,
 * example) so packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Persona KYC bond. */
export const kycPersonaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PERSONA_API_KEY',
    description:
      'Persona API key — Persona Dashboard → API Keys; use a persona_sandbox_ key while testing and a persona_production_ key in production.',
    helpUrl: 'https://app.withpersona.com/dashboard/api-keys',
    required: true,
    example: 'persona_sandbox_...',
  },
  {
    key: 'PERSONA_TEMPLATE_ID',
    description:
      'Persona inquiry template ID — Persona Dashboard → Inquiry Templates; copy the ID of the template that runs your identity checks (itmpl_ for Dynamic Flow, tmpl_ for legacy templates).',
    helpUrl: 'https://app.withpersona.com/dashboard/inquiry-templates',
    required: true,
    example: 'itmpl_...',
  },
  {
    key: 'PERSONA_WEBHOOK_SECRET',
    description:
      'Persona webhook secret — Persona Dashboard → Webhooks; add an endpoint subscribed to inquiry events and copy its secret.',
    helpUrl: 'https://app.withpersona.com/dashboard/webhooks',
    required: true,
    example: 'wbhsec_...',
  },
  {
    key: 'PERSONA_BASE_URL',
    description:
      'Persona API base URL — Optional. Defaults to https://withpersona.com/api/v1; set it only to route through a proxy or a test server (https, or http on localhost).',
    helpUrl: 'https://docs.withpersona.com/api-reference/inquiries/create-an-inquiry',
    required: false,
    example: 'https://withpersona.com/api/v1',
  },
]

registerSecrets(kycPersonaSecretDefinitions)
