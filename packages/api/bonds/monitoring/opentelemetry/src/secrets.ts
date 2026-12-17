/**
 * OpenTelemetry secret definitions — self-registered at import time so the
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

/** Secret definitions required by the OpenTelemetry monitoring bond. */
export const monitoringOpentelemetrySecretDefinitions: SecretDefinition[] = [
  {
    key: 'OTEL_EXPORTER_OTLP_ENDPOINT',
    description:
      'OTLP/HTTP endpoint — Optional. Base URL of your OpenTelemetry Collector or vendor OTLP/HTTP endpoint, without /v1/metrics or /v1/traces (they are appended); defaults to http://localhost:4318.',
    helpUrl: 'https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/',
    required: false,
    example: 'http://localhost:4318',
  },
  {
    key: 'OTEL_EXPORTER_OTLP_HEADERS',
    description:
      'OTLP request headers — Optional. Comma-separated key=value headers sent with every export, usually the auth header your telemetry vendor gives you (percent-encode spaces, as in the example).',
    helpUrl: 'https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/',
    required: false,
    example: 'Authorization=Bearer%20<token>',
  },
  {
    key: 'OTEL_SERVICE_NAME',
    description:
      'OpenTelemetry service name — The name this API reports as (the service.name resource attribute) in your metrics and tracing backend.',
    helpUrl: 'https://opentelemetry.io/docs/languages/sdk-configuration/general/',
    required: true,
    example: 'my-app-api',
  },
]

registerSecrets(monitoringOpentelemetrySecretDefinitions)
