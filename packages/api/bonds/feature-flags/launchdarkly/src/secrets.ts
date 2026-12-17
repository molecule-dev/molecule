/**
 * LaunchDarkly secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Only `LAUNCHDARKLY_SDK_KEY` is required: it is all that flag evaluation
 * needs. The API token, project key and environment key are needed together,
 * and only by the management calls (`getFlag`, `getAllFlags`, `setFlag`,
 * `deleteFlag`).
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions for the LaunchDarkly feature flags bond. */
export const featureFlagsLaunchdarklySecretDefinitions: SecretDefinition[] = [
  {
    key: 'LAUNCHDARKLY_SDK_KEY',
    description:
      'LaunchDarkly SDK key — The server-side SDK key of ONE environment (starts with sdk-): LaunchDarkly → Project settings → Environments → SDK key. Not a mobile key, a client-side ID or an API access token.',
    helpUrl: 'https://launchdarkly.com/docs/home/account/environment/keys',
    required: true,
    example: 'sdk-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
  },
  {
    key: 'LAUNCHDARKLY_API_KEY',
    description:
      'LaunchDarkly API access token — Optional; only flag management (getFlag, getAllFlags, setFlag, deleteFlag) needs it. LaunchDarkly → Organization settings → Authorization → Create token (starts with api-), with a role that can write flags.',
    helpUrl: 'https://app.launchdarkly.com/settings/authorization',
    required: false,
    example: 'api-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
  },
  {
    key: 'LAUNCHDARKLY_PROJECT_KEY',
    description:
      'LaunchDarkly project key — Optional; needed with LAUNCHDARKLY_API_KEY. The key (not the name) of the project that holds the flags: LaunchDarkly → Organization settings → Projects.',
    helpUrl: 'https://app.launchdarkly.com/settings/projects',
    required: false,
    example: 'default',
  },
  {
    key: 'LAUNCHDARKLY_ENV_KEY',
    description:
      'LaunchDarkly environment key — Optional; needed with LAUNCHDARKLY_API_KEY. The key of the environment that LAUNCHDARKLY_SDK_KEY belongs to, so management changes the flags that evaluation reads.',
    helpUrl: 'https://app.launchdarkly.com/settings/projects',
    required: false,
    example: 'production',
  },
  {
    key: 'LAUNCHDARKLY_BASE_URL',
    description:
      'LaunchDarkly SDK base URL — Optional. Replaces https://sdk.launchdarkly.com for flag polling: a Relay Proxy, https://sdk.launchdarkly.us (federal) or https://sdk.eu.launchdarkly.com (EU).',
    helpUrl: 'https://launchdarkly.com/docs/sdk/relay-proxy',
    required: false,
    example: 'https://sdk.launchdarkly.com',
  },
  {
    key: 'LAUNCHDARKLY_API_BASE_URL',
    description:
      'LaunchDarkly REST API base URL — Optional. Replaces https://app.launchdarkly.com for flag management: https://app.launchdarkly.us (federal) or https://app.eu.launchdarkly.com (EU).',
    helpUrl: 'https://launchdarkly.com/docs/home/infrastructure/federal',
    required: false,
    example: 'https://app.launchdarkly.com',
  },
]

registerSecrets(featureFlagsLaunchdarklySecretDefinitions)
