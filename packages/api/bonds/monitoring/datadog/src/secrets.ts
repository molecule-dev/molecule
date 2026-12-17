/**
 * Datadog secret definitions — self-registered at import time so the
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

/** Secret definitions read by the Datadog monitoring bond. */
export const monitoringDatadogSecretDefinitions: SecretDefinition[] = [
  {
    key: 'DD_API_KEY',
    description:
      'Datadog API key — Datadog → Organization Settings → API Keys → New Key. An API key, not an application key.',
    helpUrl: 'https://docs.datadoghq.com/account_management/api-app-keys/',
    required: true,
    example: '1a2b3c4d5e6f....',
  },
  {
    key: 'DD_SITE',
    description:
      'Datadog site — Optional. The bare site your account lives on, as shown in the Datadog site docs (datadoghq.com, datadoghq.eu, us3.datadoghq.com, us5.datadoghq.com, ap1.datadoghq.com, ddog-gov.com). No https:// and no app. prefix.',
    helpUrl: 'https://docs.datadoghq.com/getting_started/site/',
    required: false,
    example: 'datadoghq.eu',
    default: 'datadoghq.com',
  },
  {
    key: 'DD_SERVICE',
    description:
      'Datadog service name — Optional. Sent as the service tag on every metric and event (unified service tagging).',
    helpUrl: 'https://docs.datadoghq.com/getting_started/tagging/unified_service_tagging/',
    required: false,
    example: 'acme-api',
  },
  {
    key: 'DD_ENV',
    description:
      'Datadog environment — Optional. Sent as the env tag on every metric and event (unified service tagging).',
    helpUrl: 'https://docs.datadoghq.com/getting_started/tagging/unified_service_tagging/',
    required: false,
    example: 'production',
  },
  {
    key: 'DD_VERSION',
    description:
      'Datadog version — Optional. Sent as the version tag on every metric and event (unified service tagging).',
    helpUrl: 'https://docs.datadoghq.com/getting_started/tagging/unified_service_tagging/',
    required: false,
    example: '1.4.2',
  },
  {
    key: 'DD_BASE_URL',
    description:
      'Datadog API base URL — Optional. Replaces https://api.<DD_SITE> for a proxy or a compatible endpoint; an http(s) URL without the /api/v2/series path.',
    helpUrl: 'https://docs.datadoghq.com/api/latest/metrics/#submit-metrics',
    required: false,
    example: 'https://datadog-proxy.internal.example.com',
  },
]

registerSecrets(monitoringDatadogSecretDefinitions)
