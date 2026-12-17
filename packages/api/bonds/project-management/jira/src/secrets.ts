/**
 * Jira secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Jira project management bond. */
export const projectManagementJiraSecretDefinitions: SecretDefinition[] = [
  {
    key: 'JIRA_DOMAIN',
    description:
      'Your Jira Cloud site’s hostname ONLY, e.g. acme.atlassian.net — no https://, no path, no user@. Issue links (https://<JIRA_DOMAIN>/browse/ENG-123) and, unless JIRA_BASE_URL is set, API calls (https://<JIRA_DOMAIN>/rest/api/3) use it.',
    helpUrl: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/',
    required: true,
    example: 'acme.atlassian.net',
  },
  {
    key: 'JIRA_EMAIL',
    description:
      'The email address of the Atlassian account that owns JIRA_API_TOKEN; issues and comments are created as this account. Sent with the token as HTTP Basic auth. Not used when JIRA_API_TOKEN is an OAuth token given as "Bearer <token>".',
    helpUrl:
      'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
    required: true,
    example: 'bot@acme.com',
  },
  {
    key: 'JIRA_API_TOKEN',
    description:
      'Atlassian API token — id.atlassian.com → Security → API tokens → Create API token, for the JIRA_EMAIL account. An OAuth 2.0 access token works too: set it as "Bearer <token>" and point JIRA_BASE_URL at https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3. Server-side only: never send it to the browser.',
    helpUrl:
      'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
    required: true,
    example: '<atlassian-api-token>',
  },
  {
    key: 'JIRA_WEBHOOK_SECRET',
    description:
      'Jira webhook secret — Optional. Only needed to verify webhooks with verifyWebhookSignature(); the "Secret" you set on the webhook in Jira → Settings → System → WebHooks. Server-side only.',
    helpUrl: 'https://developer.atlassian.com/cloud/jira/platform/webhooks/',
    required: false,
    example: 'a-long-random-string',
  },
  {
    key: 'JIRA_BASE_URL',
    description:
      'Jira REST API base URL — Optional. The FULL v3 base URL that replaces https://<JIRA_DOMAIN>/rest/api/3 (OAuth 2.0: https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3, or an egress proxy). Must be https, except on localhost.',
    helpUrl: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/',
    required: false,
    example: 'https://api.atlassian.com/ex/jira/00000000-0000-0000-0000-000000000000/rest/api/3',
  },
]

registerSecrets(projectManagementJiraSecretDefinitions)
