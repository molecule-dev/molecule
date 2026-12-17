/**
 * Turso secret definitions — self-registered at import time so the runtime
 * secrets registry (`@molecule/api-secrets`) can drive boot-time configuration
 * reports and actionable "not configured" errors.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the Turso database bond. */
export const databaseTursoSecretDefinitions: SecretDefinition[] = [
  {
    key: 'TURSO_DATABASE_URL',
    description:
      'Turso database URL — Run `turso db show <database> --url` (or copy the URL from the database page in the Turso dashboard).',
    helpUrl: 'https://docs.turso.tech/cli/db/show',
    required: true,
    example: 'libsql://my-db-my-org.turso.io',
  },
  {
    key: 'TURSO_AUTH_TOKEN',
    description:
      'Turso auth token — Run `turso db tokens create <database>` (or Create Token on the database page in the Turso dashboard). Not needed for a local `turso dev` server.',
    helpUrl: 'https://docs.turso.tech/cli/db/tokens/create',
    required: true,
    example: 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9...',
  },
]

registerSecrets(databaseTursoSecretDefinitions)
