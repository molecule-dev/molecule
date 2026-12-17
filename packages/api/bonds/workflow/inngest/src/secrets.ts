/**
 * Inngest secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content follows the fleet formula (`description` = `"<Label> — <instructions>"`)
 * and uses the same environment variable names as Inngest's own SDKs, so an app
 * that already runs the Inngest SDK reuses its existing configuration.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Inngest workflow bond. */
export const workflowInngestSecretDefinitions: SecretDefinition[] = [
  {
    key: 'INNGEST_EVENT_KEY',
    description:
      'Inngest event key — Inngest dashboard → select the environment → Event Keys → Create Event Key. Lets this app send workflow events to that environment.',
    helpUrl: 'https://www.inngest.com/docs/platform-and-operations/keys-and-access',
    required: true,
    example: 'your-inngest-event-key',
  },
  {
    key: 'INNGEST_SIGNING_KEY',
    description:
      'Inngest signing key — Inngest dashboard → select the environment → Signing Keys. Verifies X-Inngest-Signature on requests from Inngest and authenticates REST run/event lookups.',
    helpUrl: 'https://www.inngest.com/docs/platform/signing-keys',
    required: true,
    example: 'signkey-prod-...',
  },
  {
    key: 'INNGEST_SIGNING_KEY_FALLBACK',
    description:
      'Inngest fallback signing key — Optional. Set it to the new key while rotating signing keys (Signing Keys → Create new signing key) so requests signed with either key verify with zero downtime.',
    helpUrl: 'https://www.inngest.com/docs/platform/signing-keys',
    required: false,
    example: 'signkey-prod-...',
  },
  {
    key: 'INNGEST_ENV',
    description:
      'Inngest branch environment — Optional. The branch environment name sent as x-inngest-env when the keys belong to a branch environment; leave unset for production.',
    helpUrl: 'https://www.inngest.com/docs/platform-and-operations/environments-and-branch-deploys',
    required: false,
    example: 'feature/my-branch',
  },
  {
    key: 'INNGEST_EVENT_BASE_URL',
    description:
      'Inngest Event API base URL — Optional. Defaults to https://inn.gs; set http://localhost:8288 to send events to the local Inngest Dev Server, or your self-hosted URL.',
    helpUrl: 'https://www.inngest.com/docs/local-development',
    required: false,
    example: 'http://localhost:8288',
  },
  {
    key: 'INNGEST_API_BASE_URL',
    description:
      'Inngest REST API base URL — Optional. Defaults to https://api.inngest.com; set http://localhost:8288 to look up runs on the local Inngest Dev Server, or your self-hosted URL.',
    helpUrl: 'https://api-docs.inngest.com/',
    required: false,
    example: 'http://localhost:8288',
  },
]

registerSecrets(workflowInngestSecretDefinitions)
