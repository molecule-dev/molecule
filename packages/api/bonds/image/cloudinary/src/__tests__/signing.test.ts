/**
 * Tests for Cloudinary request and delivery-URL signing, pinned to published
 * known-answer vectors (Cloudinary's signing docs and its Node SDK tests).
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { signCloudinaryDeliveryPath, signCloudinaryParams } from '../signing.js'

/**
 * Hex digest helper.
 * @param algorithm - The digest.
 * @param input - The string to hash.
 * @returns The hex digest.
 */
const hex = (algorithm: 'sha1' | 'sha256', input: string): string =>
  createHash(algorithm).update(input).digest('hex')

describe('signCloudinaryParams', () => {
  it('matches the example in Cloudinary’s signature documentation', () => {
    expect(
      signCloudinaryParams(
        {
          eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop',
          public_id: 'sample_image',
          timestamp: 1315060510,
        },
        'abcd',
      ),
    ).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e')
  })

  it('leaves file, cloud_name, resource_type, api_key and signature out of the signature', () => {
    expect(
      signCloudinaryParams(
        {
          api_key: '1234',
          cloud_name: 'demo',
          eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop',
          file: 'data',
          public_id: 'sample_image',
          resource_type: 'image',
          signature: 'old',
          timestamp: 1315060510,
        },
        'abcd',
      ),
    ).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e')
  })

  it('sorts parameters by name and skips undefined and empty values', () => {
    expect(
      signCloudinaryParams(
        { type: 'upload', folder: '', tags: [], timestamp: 5, public_id: undefined },
        's',
      ),
    ).toBe(hex('sha1', 'timestamp=5&type=uploads'))
  })

  it('joins arrays with commas and writes booleans and numbers as text', () => {
    expect(signCloudinaryParams({ tags: ['a', 'b'], invalidate: true, timestamp: 1 }, 's')).toBe(
      hex('sha1', 'invalidate=true&tags=a,b&timestamp=1s'),
    )
  })

  it('writes & inside a value as %26 (signature version 2)', () => {
    expect(signCloudinaryParams({ folder: 'a&b=c', timestamp: 1 }, 's')).toBe(
      hex('sha1', 'folder=a%26b=c&timestamp=1s'),
    )
  })

  it('signs with SHA-256 when asked', () => {
    const signature = signCloudinaryParams({ timestamp: 1 }, 's', 'sha256')
    expect(signature).toBe(hex('sha256', 'timestamp=1s'))
    expect(signature).toHaveLength(64)
  })
})

describe('signCloudinaryDeliveryPath', () => {
  it('matches the Cloudinary SDK vector for a transformed URL', () => {
    expect(signCloudinaryDeliveryPath('c_crop,h_20,w_10/image.jpg', 'b')).toBe('s--Ai4Znfl3--')
  })

  it('matches the Cloudinary SDK vector for an untransformed URL', () => {
    expect(signCloudinaryDeliveryPath('image.jpg', 'b')).toBe('s----SjmNDA--')
  })

  it('signs with SHA-256 when asked', () => {
    const digest = createHash('sha256').update('image.jpgb').digest('base64url')
    expect(signCloudinaryDeliveryPath('image.jpg', 'b', 'sha256')).toBe(
      `s--${digest.slice(0, 8)}--`,
    )
  })
})
