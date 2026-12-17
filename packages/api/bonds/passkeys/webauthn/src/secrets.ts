/**
 * Passkey relying-party settings — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors. None of
 * these are secret; they are registered so `getRpConfig()` failures name the
 * exact key to set.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Configuration keys read by `getRpConfig()`. */
export const passkeysWebAuthnSecretDefinitions: SecretDefinition[] = [
  {
    key: 'PASSKEYS_ORIGINS',
    description:
      'Passkeys — comma-separated origins the app pages are served from (scheme + host + port, no path), e.g. https://app.example.com,http://localhost:3000. Optional when APP_ORIGIN is set: it defaults to APP_ORIGIN.',
    helpUrl: 'https://www.w3.org/TR/webauthn-3/#sctn-validating-origin',
    required: false,
    example: 'https://app.example.com,http://localhost:3000',
  },
  {
    key: 'PASSKEYS_RP_ID',
    description:
      'Passkeys — relying-party id: the bare domain passkeys are bound to (no scheme, port or path), equal to or a parent of every origin host. Optional: defaults to the host of the first origin. Never change it once users have registered passkeys.',
    helpUrl: 'https://www.w3.org/TR/webauthn-3/#relying-party-identifier',
    required: false,
    example: 'example.com',
  },
  {
    key: 'PASSKEYS_RP_NAME',
    description:
      'Passkeys — app name authenticators show next to the passkey. Optional: defaults to the relying-party id.',
    helpUrl: 'https://www.w3.org/TR/webauthn-3/#dictionary-rp-credential-params',
    required: false,
    example: 'My App',
  },
]

registerSecrets(passkeysWebAuthnSecretDefinitions)
