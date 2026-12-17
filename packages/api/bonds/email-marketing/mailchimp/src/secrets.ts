/**
 * Mailchimp email-marketing secret definitions — self-registered at import
 * time so the runtime secrets registry (`@molecule/api-secrets`) can drive
 * boot-time configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Mailchimp email-marketing bond. */
export const emailMarketingMailchimpSecretDefinitions: SecretDefinition[] = [
  {
    key: 'MAILCHIMP_API_KEY',
    description:
      'Mailchimp Marketing API key — Mailchimp → Profile → Extras → API keys → Create A Key. Copy the WHOLE key: the part after the last dash (e.g. "-us21") is your datacenter and picks the API host. Server-side only: never send it to the browser.',
    helpUrl: 'https://mailchimp.com/help/about-api-keys/',
    required: true,
    pattern: '^[0-9a-f]{32}-[a-z]{2,}[0-9]+$',
    example: '<32-hex-chars>-us21',
  },
  {
    key: 'MAILCHIMP_LIST_ID',
    description:
      'Mailchimp audience id used when a call passes no listId — Mailchimp → Audience → Settings → Audience name and defaults → Audience ID (not the audience name).',
    helpUrl: 'https://mailchimp.com/help/find-audience-id/',
    required: true,
    example: 'a1b2c3d4e5',
  },
  {
    key: 'MAILCHIMP_BASE_URL',
    description:
      'Mailchimp API root — Optional. Replaces https://<dc>.api.mailchimp.com/3.0 (an egress proxy or a test double); /lists/… paths are appended, so include the /3.0 version path.',
    helpUrl: 'https://mailchimp.com/developer/marketing/docs/fundamentals/',
    required: false,
    example: 'https://us21.api.mailchimp.com/3.0',
  },
]

registerSecrets(emailMarketingMailchimpSecretDefinitions)
