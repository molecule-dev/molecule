/**
 * hCaptcha secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the hCaptcha CAPTCHA bond. */
export const captchaHcaptchaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'HCAPTCHA_SECRET_KEY',
    description:
      'hCaptcha secret key — hCaptcha dashboard → your account settings → Secret Key. Server-side only: never send it to the browser.',
    helpUrl: 'https://dashboard.hcaptcha.com/settings',
    required: true,
    example: 'ES_....',
  },
  {
    key: 'HCAPTCHA_SITE_KEY',
    description:
      'hCaptcha site key — Optional. The public key the browser widget renders with (hCaptcha dashboard → Sites); returned by getSiteKey() and sent with each verification so a token issued for another site key is rejected.',
    helpUrl: 'https://dashboard.hcaptcha.com/sites',
    required: false,
    example: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
  },
  {
    key: 'HCAPTCHA_BASE_URL',
    description:
      'hCaptcha API base URL — Optional. Replaces https://api.hcaptcha.com (an egress proxy or a test double); /siteverify is appended.',
    helpUrl: 'https://docs.hcaptcha.com/',
    required: false,
    example: 'https://api.hcaptcha.com',
  },
]

registerSecrets(captchaHcaptchaSecretDefinitions)
