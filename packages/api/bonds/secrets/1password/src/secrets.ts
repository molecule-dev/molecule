/**
 * 1Password Connect secret definitions — self-registered at import time so the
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

/** Secret definitions required by the 1Password Connect secrets bond. */
export const secrets1passwordSecretDefinitions: SecretDefinition[] = [
  {
    key: 'OP_CONNECT_HOST',
    description:
      '1Password Connect server URL — The http(s) URL of your self-hosted Connect server (1Password → Developer → Infrastructure Secrets → Connect servers), without /v1.',
    helpUrl: 'https://developer.1password.com/docs/connect/get-started/',
    required: true,
    example: 'http://localhost:8080',
  },
  {
    key: 'OP_CONNECT_TOKEN',
    description:
      '1Password Connect access token — Create a token for your Connect server with read (and write, to use set/delete) access to the vault.',
    helpUrl: 'https://developer.1password.com/docs/connect/manage-connect/',
    required: true,
    example: 'eyJhbGciOiJFUzI1NiIs...',
  },
  {
    key: 'OP_CONNECT_VAULT',
    description:
      '1Password vault — The ID or exact title of the vault that holds the secrets of this app; the Connect token must have access to it.',
    helpUrl: 'https://developer.1password.com/docs/connect/manage-connect/',
    required: true,
    example: 'Production',
  },
]

registerSecrets(secrets1passwordSecretDefinitions)
