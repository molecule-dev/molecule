/**
 * The package's public surface: what the barrel exports, the secrets it registers, and that the
 * provider bonds as the uploads provider.
 *
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import type { UploadProvider } from '@molecule/api-uploads'
import { getProvider, setProvider } from '@molecule/api-uploads'

import * as gcs from '../index.js'

describe('@molecule/api-uploads-gcs exports', () => {
  afterEach(() => {
    unbond('uploads')
  })

  it('exports the default provider with the full UploadProvider surface and its extras', () => {
    const asCore: UploadProvider = gcs.provider
    expect(typeof asCore.upload).toBe('function')
    expect(typeof asCore.abortUpload).toBe('function')
    expect(typeof asCore.deleteFile).toBe('function')
    expect(typeof asCore.getFile).toBe('function')
    expect(typeof asCore.ping).toBe('function')
    expect(typeof asCore.close).toBe('function')
    expect(typeof gcs.provider.headFile).toBe('function')
    expect(typeof gcs.provider.listFiles).toBe('function')
    expect(typeof gcs.provider.getSignedUrl).toBe('function')
  })

  it('exports the module-level operations, the factory and the env snapshot', () => {
    expect(typeof gcs.upload).toBe('function')
    expect(typeof gcs.abortUpload).toBe('function')
    expect(typeof gcs.deleteFile).toBe('function')
    expect(typeof gcs.getFile).toBe('function')
    expect(typeof gcs.createProvider).toBe('function')
    expect(typeof gcs.configFromEnv).toBe('function')
  })

  it('exports the vendor defaults and the error type', () => {
    expect(gcs.GCS_DEFAULT_BASE_URL).toBe('https://storage.googleapis.com')
    expect(gcs.GCS_DEFAULT_TOKEN_URI).toBe('https://oauth2.googleapis.com/token')
    expect(gcs.GCS_SCOPE).toBe('https://www.googleapis.com/auth/devstorage.read_write')
    expect(gcs.GCS_SIGNED_URL_MAX_EXPIRES_SECONDS).toBe(604_800)
    const error = new gcs.GcsApiError(404, { reason: 'notFound', message: 'gone' }, '')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('GcsApiError')
    expect(error.message).toBe('Google Cloud Storage error 404 (notFound): gone')
  })

  it('registers every secret it reads, with the fleet description format', () => {
    expect(gcs.uploadsGcsSecretDefinitions.map((definition) => definition.key)).toEqual([
      'GCS_BUCKET',
      'GCS_SERVICE_ACCOUNT_JSON',
      'GCS_PROJECT_ID',
      'GCS_CLIENT_EMAIL',
      'GCS_PRIVATE_KEY',
      'GCS_BASE_URL',
    ])
    for (const definition of gcs.uploadsGcsSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
      expect(definition.description).toMatch(/^[^—]+ — \S/)
    }
    expect(gcs.uploadsGcsSecretDefinitions.filter((definition) => definition.required)).toEqual([
      expect.objectContaining({ key: 'GCS_BUCKET' }),
    ])
  })

  it('never puts a PEM private key header in a secret example', () => {
    for (const definition of gcs.uploadsGcsSecretDefinitions) {
      expect(definition.example ?? '').not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/)
    }
  })

  it('bonds as the uploads provider', () => {
    setProvider(gcs.provider)
    expect(getProvider()).toBe(gcs.provider)
  })
})
