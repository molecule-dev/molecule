/**
 * Tests for the package barrel: the exported provider's shape, the public API surface, the
 * secret definitions it registers, and the SERVER-ONLY browser guard.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'
import type { UploadProvider } from '@molecule/api-uploads'

import * as barrel from '../index.js'

describe('package exports', () => {
  it('exports a provider that satisfies UploadProvider, plus the Azure extras', () => {
    const provider: UploadProvider = barrel.provider
    for (const method of ['upload', 'abortUpload', 'deleteFile', 'getFile', 'ping'] as const) {
      expect(typeof provider[method]).toBe('function')
    }
    expect(typeof barrel.provider.headFile).toBe('function')
    expect(typeof barrel.provider.getUrl).toBe('function')
    expect(typeof barrel.provider.getPresignedUrl).toBe('function')
    expect(provider.close).toBeUndefined()
  })

  it('exports the module-level functions, factory, constants and error types', () => {
    for (const name of [
      'upload',
      'abortUpload',
      'deleteFile',
      'getFile',
      'createProvider',
      'configFromEnv',
      'resolveConfig',
      'parseConnectionString',
      'validateKeyPrefix',
      'defaultBaseUrl',
      'signSharedKey',
      'sharedKeyStringToSign',
      'buildBlobSasQuery',
      'blobSasStringToSign',
      'azureFetch',
      'azureApiError',
      'parseAzureErrorBody',
      'registerLifecycleIntegration',
    ] as const) {
      expect(typeof barrel[name]).toBe('function')
    }
    expect(barrel.AZURE_STORAGE_DEFAULT_BASE_URL).toBe('https://{account}.blob.core.windows.net')
    expect(barrel.AZURE_STORAGE_API_VERSION).toBe('2023-11-03')
    expect(barrel.AZURE_BLOB_BOND_ID).toBe('uploads-azure-blob')
    expect(barrel.AZURE_BLOB_MAX_BLOCKS).toBe(50_000)
    expect(new barrel.AzureBlobApiError(500, undefined, '')).toBeInstanceOf(Error)
    expect(new barrel.AzureBlobTimeoutError(5)).toBeInstanceOf(Error)
  })

  it('registers every secret with a labelled description', () => {
    const keys = barrel.uploadsAzureBlobSecretDefinitions.map((definition) => definition.key)
    expect(keys).toEqual([
      'AZURE_STORAGE_ACCOUNT_NAME',
      'AZURE_STORAGE_ACCOUNT_KEY',
      'AZURE_STORAGE_CONTAINER',
      'AZURE_STORAGE_CONNECTION_STRING',
      'AZURE_STORAGE_BASE_URL',
    ])
    for (const definition of barrel.uploadsAzureBlobSecretDefinitions) {
      expect(definition.description).toMatch(/^[A-Z][^—]+ — \S/)
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
    expect(
      barrel.uploadsAzureBlobSecretDefinitions
        .filter((definition) => definition.required)
        .map((d) => d.key),
    ).toEqual([
      'AZURE_STORAGE_ACCOUNT_NAME',
      'AZURE_STORAGE_ACCOUNT_KEY',
      'AZURE_STORAGE_CONTAINER',
    ])
  })
})

describe('parseAzureErrorBody', () => {
  it('reads the code and the XML-escaped message', () => {
    expect(
      barrel.parseAzureErrorBody(
        '<?xml version="1.0"?><Error><Code>InvalidHeaderValue</Code><Message>Value &apos;x&apos; &amp; &lt;y&gt;</Message></Error>',
      ),
    ).toEqual({ code: 'InvalidHeaderValue', message: "Value 'x' & <y>" })
    expect(barrel.parseAzureErrorBody('')).toEqual({})
    expect(barrel.parseAzureErrorBody('<html>bad gateway</html>')).toEqual({})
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
      /@molecule\/api-uploads-azure-blob is SERVER-ONLY/,
    )
  })
})
