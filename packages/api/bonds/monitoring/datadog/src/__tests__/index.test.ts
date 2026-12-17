/**
 * Tests for the package barrel: the exported `provider` (lazy singleton),
 * self-registered secret definitions, and the bond wiring through
 * `@molecule/api-monitoring`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { getProvider, runAll, setProvider } from '@molecule/api-monitoring'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

describe('@molecule/api-monitoring-datadog exports', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockImplementation(async () => new Response('{"errors":[]}', { status: 202 }))
    process.env = { ...originalEnv, DD_API_KEY: 'test-dd-api-key' }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    unbond('monitoring')
    process.env = originalEnv
  })

  it('exports the provider, factory, client, errors, constants and secrets', () => {
    expect(typeof barrel.createProvider).toBe('function')
    expect(typeof barrel.submitSeries).toBe('function')
    expect(typeof barrel.submitEvent).toBe('function')
    expect(typeof barrel.resolveBaseUrl).toBe('function')
    expect(typeof barrel.DatadogApiError).toBe('function')
    expect(barrel.DATADOG_DEFAULT_BASE_URL).toBe('https://api.datadoghq.com')
    expect(barrel.DATADOG_DEFAULT_SITE).toBe('datadoghq.com')
    expect(barrel.DATADOG_STATUS_VALUES.down).toBe(2)
    expect(Array.isArray(barrel.monitoringDatadogSecretDefinitions)).toBe(true)
  })

  it('the exported provider implements MonitoringProvider plus flush and shutdown', () => {
    const { provider } = barrel
    expect(typeof provider.register).toBe('function')
    expect(typeof provider.deregister).toBe('function')
    expect(typeof provider.runAll).toBe('function')
    expect(typeof provider.getLatest).toBe('function')
    expect(typeof provider.getRegisteredChecks).toBe('function')
    expect(typeof provider.flush).toBe('function')
    expect(typeof provider.shutdown).toBe('function')
  })

  it('the exported provider keeps state across calls and bonds through setProvider', async () => {
    const { provider } = barrel
    provider.register({
      name: 'lazy-singleton',
      category: 'custom',
      check: async () => ({ status: 'operational' }),
    })
    expect(provider.getRegisteredChecks()).toContain('lazy-singleton')

    setProvider(provider)
    expect(getProvider()).toBe(provider)
    const health = await runAll()

    expect(health.checks['lazy-singleton'].status).toBe('operational')
    expect(provider.getLatest()).toBe(health)
    expect(provider.deregister('lazy-singleton')).toBe(true)
    await provider.flush()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://api.datadoghq.com/api/v2/series')
  })

  it('registers its secret definitions with the secrets registry on import', () => {
    expect(barrel.monitoringDatadogSecretDefinitions.map((definition) => definition.key)).toEqual([
      'DD_API_KEY',
      'DD_SITE',
      'DD_SERVICE',
      'DD_ENV',
      'DD_VERSION',
      'DD_BASE_URL',
    ])
    expect(getSecretDefinition('DD_API_KEY')).toMatchObject({
      key: 'DD_API_KEY',
      required: true,
      helpUrl: 'https://docs.datadoghq.com/account_management/api-app-keys/',
    })
    expect(getSecretDefinition('DD_SITE')).toMatchObject({
      required: false,
      default: 'datadoghq.com',
    })
    for (const definition of barrel.monitoringDatadogSecretDefinitions) {
      expect(definition.description).toMatch(/^Datadog [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/docs\.datadoghq\.com\//)
      expect(definition.example).toBeTruthy()
      expect(definition.required).toBe(definition.key === 'DD_API_KEY')
    }
  })

  it('names the secret description and setup URL in the config-missing error', async () => {
    delete process.env.DD_API_KEY

    await expect(barrel.submitSeries([])).rejects.toThrow(
      /DD_API_KEY is not set — Datadog metrics export is disabled\. Datadog API key — .*https:\/\/docs\.datadoghq\.com\/account_management\/api-app-keys\//,
    )
  })
})

describe('browser-guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('is inert in a plain node runtime (no browser globals)', async () => {
    vi.resetModules()

    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })

  it('is inert under jsdom/SSR (browser globals + node runtime)', async () => {
    vi.resetModules()
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})

    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })

  it('throws a self-naming error in a browser bundle (browser globals, no node)', async () => {
    vi.resetModules()
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../browser-guard.js')).rejects.toThrow(
      /@molecule\/api-monitoring-datadog is SERVER-ONLY/,
    )
  })
})
