/**
 * Telnyx secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`"<Label> — <instructions>"`,
 * `helpUrl`, `example`) so the package's mlcl registry secrets entry can be
 * derived from it, and packages sharing a key register byte-identical
 * definitions.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Telnyx SMS bond. */
export const smsTelnyxSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TELNYX_API_KEY',
    description:
      'Telnyx API key — Mission Control portal → Keys & Credentials → API Keys → Create API Key.',
    helpUrl: 'https://portal.telnyx.com/#/app/api-keys',
    required: true,
    example: '<telnyx-api-key>',
  },
  {
    key: 'TELNYX_FROM_NUMBER',
    description:
      "Telnyx from number — A Telnyx phone number assigned to a messaging profile, in E.164 format. Leave it unset only when TELNYX_MESSAGING_PROFILE_ID is set, to send from that profile's number pool.",
    helpUrl: 'https://portal.telnyx.com/#/app/numbers/my-numbers',
    required: true,
    example: '+15551234567',
  },
  {
    key: 'TELNYX_MESSAGING_PROFILE_ID',
    description:
      'Telnyx messaging profile ID — Optional. Mission Control portal → Messaging → your profile → copy its ID; needed for number-pool sending and alphanumeric sender IDs.',
    helpUrl: 'https://portal.telnyx.com/#/app/messaging',
    required: false,
    example: '40017f8e-49bd-4f16-9e3d-ef103f916228',
  },
  {
    key: 'TELNYX_PUBLIC_KEY',
    description:
      'Telnyx webhook public key — Optional. Mission Control portal → Keys & Credentials → Public Key; verifies the Ed25519 signature on delivery-status webhooks.',
    helpUrl: 'https://portal.telnyx.com/#/app/account/public-key',
    required: false,
  },
  {
    key: 'TELNYX_BASE_URL',
    description:
      'Telnyx API base URL — Optional. Overrides the Messaging API endpoint, e.g. to point tests at a mock server.',
    required: false,
    default: 'https://api.telnyx.com/v2',
    example: 'https://api.telnyx.com/v2',
  },
]

registerSecrets(smsTelnyxSecretDefinitions)
