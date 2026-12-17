/**
 * Infisical secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Infisical secrets bond. */
export const secretsInfisicalSecretDefinitions: SecretDefinition[] = [
  {
    key: 'INFISICAL_PROJECT_ID',
    description:
      'Infisical project ID — Open the project in Infisical → Project Settings and copy the Project ID.',
    helpUrl: 'https://app.infisical.com/',
    required: true,
    example: '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  },
  {
    key: 'INFISICAL_ENVIRONMENT',
    description:
      'Infisical environment slug — The environment to read, as its slug (dev, staging and prod by default; see Project Settings → Environments).',
    helpUrl: 'https://app.infisical.com/',
    required: true,
    example: 'prod',
  },
  {
    key: 'INFISICAL_CLIENT_ID',
    description:
      'Infisical Universal Auth client ID — Required unless INFISICAL_TOKEN is set. Create a machine identity (Organization → Access Control → Identities) with Universal Auth, add it to the project, and copy its Client ID.',
    helpUrl: 'https://infisical.com/docs/documentation/platform/identities/universal-auth',
    required: false,
    example: '1a2b3c4d-....',
  },
  {
    key: 'INFISICAL_CLIENT_SECRET',
    description:
      "Infisical Universal Auth client secret — Required unless INFISICAL_TOKEN is set. Create one on the machine identity's Universal Auth settings (Client Secrets → Create) and pair it with INFISICAL_CLIENT_ID.",
    helpUrl: 'https://infisical.com/docs/documentation/platform/identities/universal-auth',
    required: false,
    example: '9f8e7d6c....',
  },
  {
    key: 'INFISICAL_TOKEN',
    description:
      'Infisical access token — Optional alternative to Universal Auth, sent as a Bearer token. It is never renewed, so prefer INFISICAL_CLIENT_ID + INFISICAL_CLIENT_SECRET for long-running servers.',
    helpUrl: 'https://infisical.com/docs/documentation/platform/identities/machine-identities',
    required: false,
    example: 'eyJhbGciOi....',
  },
  {
    key: 'INFISICAL_BASE_URL',
    description:
      'Infisical API base URL — Optional. Leave unset for Infisical Cloud (US); set https://eu.infisical.com/api for the EU region, or your self-hosted URL ending in /api.',
    helpUrl: 'https://infisical.com/docs/api-reference/overview/introduction',
    required: false,
    example: 'https://eu.infisical.com/api',
    default: 'https://app.infisical.com/api',
  },
]

registerSecrets(secretsInfisicalSecretDefinitions)
