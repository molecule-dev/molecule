/**
 * Tests for the package barrel: the public surface is exported and the
 * internal HTTP layer is not.
 */
import { describe, expect, it } from 'vitest'

import * as mux from '../index.js'

describe('@molecule/api-media-streaming-mux barrel', () => {
  it('exports the provider, its factory and the Mux helpers', () => {
    expect(typeof mux.provider).toBe('object')
    expect(mux.provider.getSegment).toBeInstanceOf(Function)
    for (const name of [
      'createProvider',
      'createAsset',
      'getAsset',
      'deleteAsset',
      'createDirectUpload',
      'getDirectUpload',
      'uploadMedia',
      'waitForUploadAsset',
      'getPlaybackUrl',
      'getThumbnailUrl',
      'getPublicPlaybackId',
      'toStreamStatus',
      'resolutionTierForProfiles',
      'maxResolutionForProfile',
      'generateMediaPlaylist',
      'generateMasterPlaylist',
      'parseMasterPlaylist',
      'parseMediaPlaylist',
      'verifyWebhookEvent',
      'computeWebhookSignature',
      'getWebhookStreamStatus',
      'assertMuxId',
      'classifyMediaInput',
    ] as const) {
      expect(mux[name], name).toBeInstanceOf(Function)
    }
  })

  it('exports the error classes, constants and secret definitions', () => {
    expect(new mux.MuxApiError(500, undefined, '')).toBeInstanceOf(Error)
    expect(new mux.MuxInvalidResponseError('op', 'x')).toBeInstanceOf(Error)
    expect(new mux.MuxUploadError('u', 'errored', 'x')).toBeInstanceOf(Error)
    expect(new mux.MuxWebhookSignatureError('invalid_body', 'x')).toBeInstanceOf(Error)
    expect(mux.MUX_DEFAULT_BASE_URL).toBe('https://api.mux.com/video/v1')
    expect(mux.MUX_STREAM_BASE_URL).toBe('https://stream.mux.com')
    expect(mux.MUX_WEBHOOK_TOLERANCE_SECONDS).toBe(300)
    expect(mux.mediaStreamingMuxSecretDefinitions).toHaveLength(4)
  })

  it('does not expose the internal HTTP layer', () => {
    const exported = mux as Record<string, unknown>
    for (const name of ['muxApiRequest', 'sendTracked', 'reportFailure', 'readData', 'BOND_NAME']) {
      expect(exported[name], name).toBeUndefined()
    }
  })
})
