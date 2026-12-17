/**
 * Tests for the package barrel: the public API it exports, the ready-made
 * `provider` instance, and the secret definitions importing it registers.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'

describe('@molecule/api-monitoring-opentelemetry barrel', () => {
  it('exports the provider factory, the ready-made provider and the exporter API', () => {
    for (const name of [
      'createProvider',
      'exportMetrics',
      'exportTraces',
      'resolveSignalUrl',
      'resolveHeaders',
      'resolveResource',
      'resolveExportTimeoutMs',
      'serializeMetrics',
      'serializeSpans',
      'parseKeyValueList',
      'parseKeyValueEntries',
      'generateTraceId',
      'generateSpanId',
      'toUnixNano',
      'toAnyValue',
      'toKeyValues',
    ] as const) {
      expect(typeof barrel[name]).toBe('function')
    }
    expect(barrel.OpenTelemetryApiError.prototype).toBeInstanceOf(Error)
    expect(barrel.monitoringOpentelemetrySecretDefinitions).toHaveLength(3)
  })

  it('exports a provider instance with the monitoring API plus flush() and shutdown()', () => {
    const { provider } = barrel

    expect(provider.getRegisteredChecks()).toEqual([])
    expect(provider.getLatest()).toBeNull()
    expect(typeof provider.flush).toBe('function')
    expect(typeof provider.shutdown).toBe('function')
  })

  it('creates the ready-made provider with no timer running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      vi.resetModules()
      await import('../index.js')

      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('registers the OTEL_* secret definitions on import', () => {
    expect(getSecretDefinition('OTEL_SERVICE_NAME')).toMatchObject({
      key: 'OTEL_SERVICE_NAME',
      required: true,
      example: 'my-app-api',
    })
    expect(getSecretDefinition('OTEL_EXPORTER_OTLP_ENDPOINT')).toMatchObject({
      required: false,
      example: 'http://localhost:4318',
    })
    expect(getSecretDefinition('OTEL_EXPORTER_OTLP_HEADERS')).toMatchObject({
      required: false,
      example: 'Authorization=Bearer%20<token>',
    })
  })
})
