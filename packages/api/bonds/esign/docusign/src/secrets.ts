/**
 * DocuSign secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Authentication is either-or, so neither half is marked required: set
 * `DOCUSIGN_ACCESS_TOKEN` (a ready OAuth token), or the JWT Grant trio
 * `DOCUSIGN_INTEGRATION_KEY` + `DOCUSIGN_USER_ID` + `DOCUSIGN_PRIVATE_KEY`.
 * The provider names the exact missing key at the first call.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the DocuSign e-signature bond. */
export const esignDocusignSecretDefinitions: SecretDefinition[] = [
  {
    key: 'DOCUSIGN_ACCOUNT_ID',
    description:
      'DocuSign API account ID — DocuSign Admin → Apps and Keys → My Account Information → API Account ID (a GUID).',
    helpUrl: 'https://admindemo.docusign.com/apps-and-keys',
    required: true,
    example: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b',
  },
  {
    key: 'DOCUSIGN_ACCESS_TOKEN',
    description:
      'DocuSign access token — Optional. An OAuth access token with the `signature` scope, sent as-is; tokens expire after about 8 hours, so long-running servers use JWT Grant (DOCUSIGN_INTEGRATION_KEY + DOCUSIGN_USER_ID + DOCUSIGN_PRIVATE_KEY) instead.',
    helpUrl: 'https://developers.docusign.com/platform/auth/',
    required: false,
    example: 'eyJ0eXAiOiJNVCIsImFsZyI6IlJTMjU2In0...',
  },
  {
    key: 'DOCUSIGN_INTEGRATION_KEY',
    description:
      'DocuSign integration key — Apps and Keys → Add App and Integration Key; the app’s Integration Key (client ID), used for JWT Grant.',
    helpUrl: 'https://admindemo.docusign.com/apps-and-keys',
    required: false,
    example: '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d',
  },
  {
    key: 'DOCUSIGN_USER_ID',
    description:
      'DocuSign user ID — Apps and Keys → My Account Information → User ID; the GUID of the user the app acts as through JWT Grant (that user must grant consent once).',
    helpUrl: 'https://admindemo.docusign.com/apps-and-keys',
    required: false,
    example: '9f8e7d6c-5b4a-3928-1716-0f1e2d3c4b5a',
  },
  {
    key: 'DOCUSIGN_PRIVATE_KEY',
    description:
      'DocuSign RSA private key — Apps and Keys → your app → Service Integration → Generate RSA; paste the PEM private key (line breaks may be written as \\n).',
    helpUrl: 'https://admindemo.docusign.com/apps-and-keys',
    required: false,
    example: '<pkcs1-or-pkcs8-pem-private-key-with-escaped-newlines>',
  },
  {
    key: 'DOCUSIGN_WEBHOOK_SECRET',
    description:
      'DocuSign Connect HMAC key — DocuSign Admin → Connect → Connect Keys → Add Secret Key, then enable "Include HMAC Signature" on the Connect configuration; verifies the X-DocuSign-Signature-1 header on webhook deliveries.',
    helpUrl: 'https://developers.docusign.com/platform/webhooks/connect/hmac/',
    required: true,
    example: 'kZ1pQ8sV3wX6yB9cE2fH5jL7nP0rT4uW8zA1dG3iK6m=',
  },
  {
    key: 'DOCUSIGN_BASE_URL',
    description:
      'DocuSign REST base URL — Optional. Apps and Keys → My Account Information → Account Base URI (e.g. https://na1.docusign.net) for production; defaults to the developer sandbox https://demo.docusign.net/restapi.',
    helpUrl: 'https://developers.docusign.com/platform/account/',
    required: false,
    default: 'https://demo.docusign.net/restapi',
    example: 'https://na1.docusign.net/restapi',
  },
]

registerSecrets(esignDocusignSecretDefinitions)
