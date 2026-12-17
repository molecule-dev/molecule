/**
 * Salesforce CRM secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Salesforce CRM bond. */
export const crmSalesforceSecretDefinitions: SecretDefinition[] = [
  {
    key: 'SALESFORCE_INSTANCE_URL',
    description:
      "Your org's My Domain URL — Salesforce Setup → My Domain → Current My Domain URL, as https://<my-domain>.my.salesforce.com with no path. Every REST call and the OAuth token request go to this host only.",
    helpUrl: 'https://help.salesforce.com/s/articleView?id=sf.domain_name_overview.htm&type=5',
    required: true,
    example: 'https://acme.my.salesforce.com',
  },
  {
    key: 'SALESFORCE_ACCESS_TOKEN',
    description:
      'Salesforce OAuth access token (session id) — Optional when SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET are set, which take precedence and renew the token on their own. A bare access token expires with its session and cannot be renewed by the bond. Server-side only: never send it to the browser.',
    helpUrl: 'https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_flows.htm&type=5',
    required: false,
    example: '<salesforce-access-token>',
  },
  {
    key: 'SALESFORCE_CLIENT_ID',
    description:
      "Consumer key of a Salesforce connected app (or External Client App) — Setup → App Manager → your app → View → Manage Consumer Details. Enable the client credentials flow and set its Run As user, or also set SALESFORCE_REFRESH_TOKEN. The app needs the 'api' scope.",
    helpUrl:
      'https://help.salesforce.com/s/articleView?id=sf.connected_app_client_credentials_setup.htm&type=5',
    required: false,
    example: '<salesforce-consumer-key>',
  },
  {
    key: 'SALESFORCE_CLIENT_SECRET',
    description:
      'Consumer secret of the same connected app, shown next to SALESFORCE_CLIENT_ID. Server-side only: never send it to the browser.',
    helpUrl:
      'https://help.salesforce.com/s/articleView?id=sf.connected_app_client_credentials_setup.htm&type=5',
    required: false,
    example: '0000000000000000000000000000000000000000000000000000000000000000',
  },
  {
    key: 'SALESFORCE_REFRESH_TOKEN',
    description:
      'OAuth refresh token for the connected app — Optional. When set with SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET, the bond uses the refresh-token grant instead of the client credentials grant. Server-side only.',
    helpUrl:
      'https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_refresh_token_flow.htm&type=5',
    required: false,
    example: '<salesforce-refresh-token>',
  },
  {
    key: 'SALESFORCE_API_VERSION',
    description: 'Salesforce REST API version — Optional, default 62.0. Written as 62.0 or v62.0.',
    helpUrl: 'https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/',
    required: false,
    example: '62.0',
    default: '62.0',
  },
  {
    key: 'SALESFORCE_BASE_URL',
    description:
      'Replaces SALESFORCE_INSTANCE_URL for every call — Optional (an egress proxy or a test double). /services/data/vXX.X/… and /services/oauth2/token are appended to it.',
    helpUrl: 'https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/',
    required: false,
    example: 'https://acme.my.salesforce.com',
  },
]

registerSecrets(crmSalesforceSecretDefinitions)
