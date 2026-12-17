/**
 * Cloudflare Turnstile secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Cloudflare Turnstile CAPTCHA bond. */
export const captchaTurnstileSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TURNSTILE_SECRET_KEY',
    description:
      'Cloudflare Turnstile secret key — Cloudflare dashboard → Turnstile → your widget → Settings → Secret Key. Server-side only: never send it to the browser.',
    helpUrl: 'https://developers.cloudflare.com/turnstile/get-started/',
    required: true,
    example: '0x4AAAA....',
  },
  {
    key: 'TURNSTILE_SITE_KEY',
    description:
      'Cloudflare Turnstile site key — Optional. The public key the browser widget renders with (Cloudflare dashboard → Turnstile → your widget → Site Key); returned by getSiteKey().',
    helpUrl: 'https://developers.cloudflare.com/turnstile/get-started/',
    required: false,
    example: '0x4AAAA....',
  },
  {
    key: 'TURNSTILE_BASE_URL',
    description:
      'Cloudflare Turnstile API base URL — Optional. Replaces https://challenges.cloudflare.com/turnstile/v0 (an egress proxy or a test double); /siteverify is appended.',
    helpUrl: 'https://developers.cloudflare.com/turnstile/get-started/server-side-validation/',
    required: false,
    example: 'https://challenges.cloudflare.com/turnstile/v0',
  },
]

registerSecrets(captchaTurnstileSecretDefinitions)
