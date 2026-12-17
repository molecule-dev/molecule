/**
 * PostHog feature flags secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * `POSTHOG_API_KEY` and `POSTHOG_HOST` are shared with
 * `@molecule/api-analytics-posthog` and are byte-identical to that bond's
 * definitions, so registration order never matters when an app installs both.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the PostHog feature flags bond. */
export const featureFlagsPosthogSecretDefinitions: SecretDefinition[] = [
  {
    key: 'POSTHOG_API_KEY',
    description:
      'PostHog project API key — Copy the Project API key from PostHog → Project settings.',
    helpUrl: 'https://app.posthog.com/settings/project',
    required: true,
    example: 'phc_...',
  },
  {
    key: 'POSTHOG_PERSONAL_API_KEY',
    description:
      'PostHog personal API key — Optional. Only needed to list, create, update or delete flags. Create one in PostHog → Settings → Personal API keys with the feature_flag:read and feature_flag:write scopes.',
    helpUrl: 'https://app.posthog.com/settings/user-api-keys',
    required: false,
    example: 'phx_...',
  },
  {
    key: 'POSTHOG_PROJECT_ID',
    description:
      'PostHog project ID — Optional. Needed together with POSTHOG_PERSONAL_API_KEY to list, create, update or delete flags. Copy the Project ID from PostHog → Project settings.',
    helpUrl: 'https://app.posthog.com/settings/project',
    required: false,
    example: '12345',
  },
  {
    key: 'POSTHOG_HOST',
    description:
      'PostHog host — Origin of your PostHog instance (US cloud, EU cloud, or self-hosted).',
    required: false,
    example: 'https://us.i.posthog.com',
    default: 'https://app.posthog.com',
  },
]

registerSecrets(featureFlagsPosthogSecretDefinitions)
