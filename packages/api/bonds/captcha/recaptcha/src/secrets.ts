/**
 * Google reCAPTCHA secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/**
 * The form `RECAPTCHA_MIN_SCORE` must take: a decimal from `0` to `1` such as
 * `0.5`, `0`, `1` or `0.75`. The secrets registry's boot-time validation and
 * the bond's own parsing use this same pattern.
 */
export const RECAPTCHA_MIN_SCORE_PATTERN = '^(?:0(?:\\.[0-9]+)?|1(?:\\.0+)?)$'

/** Secret definitions used by the Google reCAPTCHA CAPTCHA bond. */
export const captchaRecaptchaSecretDefinitions: SecretDefinition[] = [
  {
    key: 'RECAPTCHA_SECRET_KEY',
    description:
      'Google reCAPTCHA secret key — the secret paired with your site key in the reCAPTCHA admin console. Server-side only: never send it to the browser.',
    helpUrl: 'https://www.google.com/recaptcha/admin',
    required: true,
    example: '6L....',
  },
  {
    key: 'RECAPTCHA_SITE_KEY',
    description:
      'Google reCAPTCHA site key — Optional. The public key the browser widget (v2) or grecaptcha.execute() (v3) uses; returned by getSiteKey().',
    helpUrl: 'https://www.google.com/recaptcha/admin',
    required: false,
    example: '6L....',
  },
  {
    key: 'RECAPTCHA_MIN_SCORE',
    description:
      'reCAPTCHA v3 score threshold — Optional, a number from 0 to 1 (default 0.5). A v3 token scoring below it fails verification with score-below-threshold. v2 tokens carry no score and ignore it.',
    helpUrl: 'https://developers.google.com/recaptcha/docs/v3#interpreting_the_score',
    required: false,
    pattern: '^(?:0(?:\\.[0-9]+)?|1(?:\\.0+)?)$',
    default: '0.5',
    example: '0.5',
  },
  {
    key: 'RECAPTCHA_BASE_URL',
    description:
      'Google reCAPTCHA API base URL — Optional. Replaces https://www.google.com/recaptcha/api (https://www.recaptcha.net/recaptcha/api where google.com is unreachable, an egress proxy, or a test double); /siteverify is appended.',
    helpUrl: 'https://developers.google.com/recaptcha/docs/verify',
    required: false,
    example: 'https://www.google.com/recaptcha/api',
  },
]

registerSecrets(captchaRecaptchaSecretDefinitions)
