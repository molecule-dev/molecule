/**
 * Cloudinary request and delivery-URL signing (`node:crypto`, no SDK).
 *
 * @module
 */

import { createHash } from 'node:crypto'

import type { CloudinarySignatureAlgorithm } from './types.js'

/** A value that can appear in a signed Cloudinary request. Arrays are joined with commas. */
export type CloudinarySignableValue = string | number | boolean | readonly string[]

/** Parameters Cloudinary leaves out of the string to sign. */
const UNSIGNED_PARAMS = new Set(['file', 'cloud_name', 'resource_type', 'api_key', 'signature'])

/**
 * Serializes one parameter value the way Cloudinary does before signing.
 * @param value - The parameter value.
 * @returns The value as it appears in the string to sign.
 */
const serialize = (value: CloudinarySignableValue): string =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : value.join(',')

/**
 * Whether a parameter takes part in the signature: Cloudinary skips empty values.
 * @param value - The parameter value.
 * @returns `true` when the value is present and non-empty.
 */
const isPresent = (value: CloudinarySignableValue | undefined): value is CloudinarySignableValue =>
  value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)

/**
 * Signs Upload/Admin API request parameters: every parameter except `file`,
 * `cloud_name`, `resource_type`, `api_key` and `signature`, sorted by name,
 * joined as `key=value` pairs with `&`, followed directly by the API secret,
 * hashed and hex-encoded. Empty values are skipped, and a `&` inside a pair is
 * written as `%26` (Cloudinary's signature version 2), so a value can never
 * pose as an extra parameter.
 *
 * @param params - The request parameters (including `timestamp`).
 * @param apiSecret - The Cloudinary API secret.
 * @param algorithm - Digest to use. Defaults to `'sha1'`.
 * @returns The hex signature to send as the `signature` parameter.
 */
export const signCloudinaryParams = (
  params: Readonly<Record<string, CloudinarySignableValue | undefined>>,
  apiSecret: string,
  algorithm: CloudinarySignatureAlgorithm = 'sha1',
): string => {
  const toSign = Object.keys(params)
    .filter((key) => !UNSIGNED_PARAMS.has(key))
    .sort()
    .flatMap((key) => {
      const value = params[key]
      return isPresent(value) ? [`${key}=${serialize(value)}`.replace(/&/g, '%26')] : []
    })
    .join('&')
  return createHash(algorithm)
    .update(toSign + apiSecret)
    .digest('hex')
}

/**
 * Builds the `s--…--` delivery-URL signature component: the first 8 characters
 * of the URL-safe base64 digest of `<transformation>/<public id>.<extension>`
 * (no version) followed directly by the API secret.
 *
 * @param pathToSign - The transformation and public ID, joined by `/` (just the public ID when there is no transformation).
 * @param apiSecret - The Cloudinary API secret.
 * @param algorithm - Digest to use. Defaults to `'sha1'`.
 * @returns The signature path component, for example `s--Ai4Znfl3--`.
 */
export const signCloudinaryDeliveryPath = (
  pathToSign: string,
  apiSecret: string,
  algorithm: CloudinarySignatureAlgorithm = 'sha1',
): string => {
  const digest = createHash(algorithm)
    .update(pathToSign + apiSecret)
    .digest('base64url')
  return `s--${digest.slice(0, 8)}--`
}
