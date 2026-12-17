/**
 * Confluence secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Confluence documents bond. */
export const documentsConfluenceSecretDefinitions: SecretDefinition[] = [
  {
    key: 'CONFLUENCE_DOMAIN',
    description:
      'Confluence Cloud site hostname — the host in your Confluence URL, such as your-site.atlassian.net. Hostname only: no https://, no /wiki, no port, no user@. The API token is sent only to this host (or to CONFLUENCE_BASE_URL when set).',
    helpUrl: 'https://developer.atlassian.com/cloud/confluence/rest/v2/intro/',
    required: true,
    example: 'your-site.atlassian.net',
  },
  {
    key: 'CONFLUENCE_EMAIL',
    description:
      'Email address of the Atlassian account the API token belongs to, sent with the token as HTTP Basic auth. The bond sees only the spaces and pages this account can see, and pages it creates are authored by this account.',
    helpUrl:
      'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
    required: true,
    example: 'docs-bot@your-company.com',
  },
  {
    key: 'CONFLUENCE_API_TOKEN',
    description:
      'Atlassian API token of the CONFLUENCE_EMAIL account — id.atlassian.com/manage-profile/security/api-tokens → Create API token. Server-side only: never send it to the browser.',
    helpUrl:
      'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
    required: true,
    example: 'ATATT3xFfGF0....',
  },
  {
    key: 'CONFLUENCE_SPACE_ID',
    description:
      'Confluence space id — Optional. The numeric id of the one space the bond may use (not the space key; look it up with GET https://<CONFLUENCE_DOMAIN>/wiki/api/v2/spaces?keys=<KEY>). When set, search() looks only in that space, getPage() reads a page in another space as missing (null), and every other method refuses it. Unset, the bond reaches every space the account can see.',
    helpUrl: 'https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-space/',
    required: false,
    example: '98765',
  },
  {
    key: 'CONFLUENCE_BASE_URL',
    description:
      'Confluence REST API v2 base URL — Optional, defaults to https://<CONFLUENCE_DOMAIN>/wiki/api/v2. Replaces the whole v2 base and must end in /api/v2, because search() calls the /rest/api path beside it: an egress proxy, a test double, or the Atlassian API gateway that scoped API tokens use (https://api.atlassian.com/ex/confluence/<cloudId>/wiki/api/v2). Must be https (http only for localhost), without credentials, a query or a fragment.',
    helpUrl: 'https://developer.atlassian.com/cloud/confluence/rest/v2/intro/',
    required: false,
    example: 'https://your-site.atlassian.net/wiki/api/v2',
  },
]

registerSecrets(documentsConfluenceSecretDefinitions)
