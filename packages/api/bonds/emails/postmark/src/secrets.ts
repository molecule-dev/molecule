/**
 * Postmark secret definitions — self-registered at import time so the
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

/** Secret definitions required by the Postmark email bond. */
export const emailsPostmarkSecretDefinitions: SecretDefinition[] = [
  {
    key: 'POSTMARK_SERVER_TOKEN',
    description:
      'Postmark server API token — Postmark → Servers → your server → API Tokens → copy the Server API token (not the account token).',
    helpUrl: 'https://account.postmarkapp.com/servers',
    required: true,
    example: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
  },
  {
    key: 'POSTMARK_MESSAGE_STREAM',
    description:
      'Postmark message stream — Optional. The ID of the message stream to send through (Postmark → Servers → your server → Message Streams); when unset Postmark uses the default transactional stream "outbound".',
    helpUrl: 'https://account.postmarkapp.com/servers',
    required: false,
    example: 'outbound',
  },
  {
    key: 'POSTMARK_BASE_URL',
    description:
      'Postmark API base URL — Optional. Only set for a credential broker or a Postmark-compatible endpoint; the default is fine.',
    helpUrl: 'https://postmarkapp.com/developer/api/overview',
    required: false,
    example: 'https://api.postmarkapp.com',
  },
]

registerSecrets(emailsPostmarkSecretDefinitions)
