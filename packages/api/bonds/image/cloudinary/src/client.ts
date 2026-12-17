/**
 * Cloudinary HTTP client — thin `fetch` wrappers around the signed upload,
 * signed destroy and signed delivery calls. No SDK.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { CLOUDINARY_DEFAULT_BASE_URL } from './constants.js'
import { CloudinaryApiError, type CloudinaryErrorBody } from './errors.js'
import {
  type CloudinarySignableValue,
  signCloudinaryDeliveryPath,
  signCloudinaryParams,
} from './signing.js'
import type {
  CloudinaryDeliveryType,
  CloudinaryOperation,
  CloudinarySignatureAlgorithm,
  CloudinaryUploadedImage,
} from './types.js'

/** The bond id reported to `trackBondFailure`. */
const BOND_ID = 'image-cloudinary'

/** What a missing credential disables, for the "not configured" error. */
const CAPABILITY = 'Cloudinary image processing'

/** Cloudinary credentials, read from the environment on every call. */
export interface CloudinaryCredentials {
  /** `CLOUDINARY_CLOUD_NAME`. */
  cloudName: string
  /** `CLOUDINARY_API_KEY`. */
  apiKey: string
  /** `CLOUDINARY_API_SECRET`. */
  apiSecret: string
}

/** Request settings resolved from the provider config. */
export interface CloudinaryRequestSettings {
  /** Digest for request and URL signatures. */
  signatureAlgorithm: CloudinarySignatureAlgorithm
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
}

/** Optional upload parameters this bond sends. */
export interface CloudinaryUploadParams {
  /** Delivery type of the upload. */
  type: CloudinaryDeliveryType
  /** Folder for the upload. */
  folder?: string
  /** Whether to ask for embedded metadata and transparency analysis. */
  mediaMetadata?: boolean
}

/** Where a signed delivery URL points. */
export interface CloudinaryDeliveryTarget {
  /** CDN base URL without a trailing slash. */
  deliveryBaseUrl: string
  /** Delivery type of the asset. */
  deliveryType: CloudinaryDeliveryType
  /** The transformation string (empty for none). */
  transformation: string
  /** The uploaded asset. */
  uploaded: Pick<CloudinaryUploadedImage, 'publicId' | 'version'>
  /** The extension to deliver (selects the output format). */
  extension: string
}

/**
 * Reports a failed Cloudinary call to `trackBondFailure`. HTTP errors are
 * reported per status (`CloudinaryHttp401`) so a bad key and a rate limit
 * stay separate failure classes.
 *
 * @param operation - The Cloudinary call that failed.
 * @param error - The thrown value.
 */
export const trackCloudinaryFailure = (operation: CloudinaryOperation, error: unknown): void => {
  if (error instanceof CloudinaryApiError) {
    trackBondFailure({
      bond: BOND_ID,
      operation,
      error: { name: `CloudinaryHttp${error.status}` },
      ...(error.code ? { detail: error.code } : {}),
    })
    return
  }
  trackBondFailure({ bond: BOND_ID, operation, error })
}

/**
 * Throws (and reports) the "not configured" error for a missing credential.
 * Typed `never`, so it can stand in for the missing value in an `||` chain.
 *
 * @param key - The missing environment variable.
 * @throws {Error} Always — the tagged `config.notConfigured` error from `@molecule/api-secrets`.
 */
const notConfigured = (key: string): never => {
  const error = configNotConfiguredError(key, CAPABILITY)
  trackCloudinaryFailure('upload', error)
  throw error
}

/**
 * Reads the Cloudinary credentials from the environment. Called inside every
 * operation — never at import time — so values a secrets bond resolves after
 * import are honored. A missing value is reported under the `upload`
 * operation, the call it blocks.
 *
 * @returns The credentials.
 * @throws {Error} The tagged `config.notConfigured` error naming the first missing variable.
 */
export const readCredentials = (): CloudinaryCredentials => ({
  cloudName: process.env.CLOUDINARY_CLOUD_NAME || notConfigured('CLOUDINARY_CLOUD_NAME'),
  apiKey: process.env.CLOUDINARY_API_KEY || notConfigured('CLOUDINARY_API_KEY'),
  apiSecret: process.env.CLOUDINARY_API_SECRET || notConfigured('CLOUDINARY_API_SECRET'),
})

/**
 * Resolves the REST API base URL on each call, trimming any trailing slash.
 *
 * @returns `CLOUDINARY_BASE_URL`, or `CLOUDINARY_DEFAULT_BASE_URL` when unset.
 */
export const resolveApiBaseUrl = (): string =>
  (process.env.CLOUDINARY_BASE_URL || CLOUDINARY_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Cloudinary's `{ error: { message, code } }` shape.
 * @param parsed - The parsed response body.
 * @returns The normalized error body, or `undefined` when there was no `error` object.
 */
const toErrorBody = (parsed: unknown): CloudinaryErrorBody | undefined => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined
  const { message, code } = parsed.error
  return {
    message: typeof message === 'string' ? message : undefined,
    code: typeof code === 'string' ? code : undefined,
  }
}

/**
 * Reads the image density from Cloudinary's embedded-metadata map.
 * @param metadata - The `image_metadata` object of an upload response.
 * @returns The DPI when it is a positive number, otherwise `undefined`.
 */
const toDensity = (metadata: unknown): number | undefined => {
  if (!isRecord(metadata)) return undefined
  const dpi = Number(metadata.DPI)
  return Number.isFinite(dpi) && dpi > 0 ? dpi : undefined
}

/**
 * Narrows an upload response to the fields this bond uses.
 * @param parsed - The parsed response body.
 * @returns The uploaded image, or `undefined` when a required field is missing.
 */
const toUploadedImage = (parsed: unknown): CloudinaryUploadedImage | undefined => {
  if (!isRecord(parsed)) return undefined
  const {
    public_id: publicId,
    version,
    format,
    width,
    height,
    bytes,
    semi_transparent: semiTransparent,
  } = parsed
  if (
    typeof publicId !== 'string' ||
    typeof version !== 'number' ||
    typeof format !== 'string' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  ) {
    return undefined
  }
  return {
    publicId,
    version,
    format,
    width,
    height,
    bytes: typeof bytes === 'number' ? bytes : undefined,
    semiTransparent: typeof semiTransparent === 'boolean' ? semiTransparent : undefined,
    density: toDensity(parsed.image_metadata),
  }
}

/**
 * Current Unix time in seconds, as Cloudinary's `timestamp` parameter expects.
 * @returns Whole seconds since the epoch.
 */
const unixTimestamp = (): number => Math.floor(Date.now() / 1000)

/**
 * Builds the REST URL of an image endpoint.
 * @param cloudName - The Cloudinary cloud name.
 * @param action - `upload` or `destroy`.
 * @returns The endpoint URL.
 */
const imageEndpoint = (cloudName: string, action: 'upload' | 'destroy'): string =>
  `${resolveApiBaseUrl()}/v1_1/${encodeURIComponent(cloudName)}/image/${action}`

/**
 * Uploads an image with a signed request
 * (`POST {base}/v1_1/{cloud}/image/upload`, multipart). Failures are reported
 * to `trackBondFailure` before they are rethrown.
 *
 * @param input - The image bytes.
 * @param params - Delivery type, folder and metadata options.
 * @param credentials - The Cloudinary credentials.
 * @param settings - Signature algorithm and timeout.
 * @returns The uploaded image's public ID, version, format and dimensions.
 * @throws {CloudinaryApiError} When Cloudinary answers with a non-2xx status.
 * @throws {Error} When the request fails or the response lacks required fields.
 */
export const uploadImage = async (
  input: Buffer,
  params: CloudinaryUploadParams,
  credentials: CloudinaryCredentials,
  settings: CloudinaryRequestSettings,
): Promise<CloudinaryUploadedImage> => {
  try {
    const signed: Record<string, CloudinarySignableValue | undefined> = {
      folder: params.folder,
      media_metadata: params.mediaMetadata === true ? 1 : undefined,
      timestamp: unixTimestamp(),
      type: params.type,
    }
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(input)]), 'image')
    for (const [key, value] of Object.entries(signed)) {
      if (value !== undefined) form.append(key, String(value))
    }
    form.append('api_key', credentials.apiKey)
    form.append(
      'signature',
      signCloudinaryParams(signed, credentials.apiSecret, settings.signatureAlgorithm),
    )

    const response = await fetch(imageEndpoint(credentials.cloudName, 'upload'), {
      method: 'POST',
      redirect: 'error',
      body: form,
      signal: AbortSignal.timeout(settings.timeoutMs),
    })
    const text = await response.text()
    const parsed = parseJson(text)
    if (!response.ok) {
      throw new CloudinaryApiError('upload', response.status, toErrorBody(parsed), text)
    }
    const uploaded = toUploadedImage(parsed)
    if (!uploaded) {
      throw new Error(
        `Cloudinary upload returned an unexpected response (missing public_id, version, format, width or height): ${text.slice(0, 200)}`,
      )
    }
    return uploaded
  } catch (error) {
    trackCloudinaryFailure('upload', error)
    throw error
  }
}

/**
 * Builds a signed delivery URL:
 * `{deliveryBaseUrl}/{cloud}/image/{type}/s--{signature}--/{transformation}/v{version}/{publicId}.{extension}`.
 * The signature covers the transformation, public ID and extension, so it
 * works whether or not the product environment enforces strict
 * transformations, and it is required for `authenticated` assets.
 *
 * @param target - The asset, transformation and output extension.
 * @param credentials - The Cloudinary credentials.
 * @param algorithm - Digest for the URL signature.
 * @returns The delivery URL.
 */
export const buildDeliveryUrl = (
  target: CloudinaryDeliveryTarget,
  credentials: CloudinaryCredentials,
  algorithm: CloudinarySignatureAlgorithm,
): string => {
  const source = `${encodeURIComponent(target.uploaded.publicId).replace(/%2F/g, '/').replace(/%3A/g, ':')}.${target.extension}`
  const pathToSign = target.transformation ? `${target.transformation}/${source}` : source
  const signature = signCloudinaryDeliveryPath(pathToSign, credentials.apiSecret, algorithm)
  return [
    target.deliveryBaseUrl,
    encodeURIComponent(credentials.cloudName),
    'image',
    target.deliveryType,
    signature,
    ...(target.transformation ? [target.transformation] : []),
    `v${target.uploaded.version}`,
    source,
  ].join('/')
}

/**
 * Downloads a transformed image from the delivery CDN. Cloudinary explains a
 * failed delivery in the `X-Cld-Error` header, which becomes the error
 * message. Failures are reported to `trackBondFailure` before they are rethrown.
 *
 * @param url - The signed delivery URL.
 * @param settings - Request timeout.
 * @returns The image bytes.
 * @throws {CloudinaryApiError} When the CDN answers with a non-2xx status.
 * @throws {Error} When the request fails.
 */
export const fetchDerivedImage = async (
  url: string,
  settings: CloudinaryRequestSettings,
): Promise<Buffer> => {
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(settings.timeoutMs),
    })
    if (!response.ok) {
      const text = await response.text()
      const reason = response.headers.get('x-cld-error') ?? undefined
      const body = reason === undefined ? undefined : { message: reason, code: undefined }
      throw new CloudinaryApiError('deliver', response.status, body, text)
    }
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    trackCloudinaryFailure('deliver', error)
    throw error
  }
}

/**
 * Deletes an uploaded image and invalidates its CDN copies with a signed
 * request (`POST {base}/v1_1/{cloud}/image/destroy`). Failures are reported
 * to `trackBondFailure` before they are rethrown.
 *
 * @param publicId - The public ID to delete.
 * @param type - The asset's delivery type.
 * @param credentials - The Cloudinary credentials.
 * @param settings - Signature algorithm and timeout.
 * @throws {CloudinaryApiError} When Cloudinary answers with a non-2xx status.
 * @throws {Error} When the request fails.
 */
export const destroyImage = async (
  publicId: string,
  type: CloudinaryDeliveryType,
  credentials: CloudinaryCredentials,
  settings: CloudinaryRequestSettings,
): Promise<void> => {
  try {
    const signed: Record<string, CloudinarySignableValue> = {
      invalidate: true,
      public_id: publicId,
      timestamp: unixTimestamp(),
      type,
    }
    const body = new URLSearchParams()
    for (const [key, value] of Object.entries(signed)) body.append(key, String(value))
    body.append('api_key', credentials.apiKey)
    body.append(
      'signature',
      signCloudinaryParams(signed, credentials.apiSecret, settings.signatureAlgorithm),
    )

    const response = await fetch(imageEndpoint(credentials.cloudName, 'destroy'), {
      method: 'POST',
      redirect: 'error',
      body,
      signal: AbortSignal.timeout(settings.timeoutMs),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new CloudinaryApiError('destroy', response.status, toErrorBody(parseJson(text)), text)
    }
  } catch (error) {
    trackCloudinaryFailure('destroy', error)
    throw error
  }
}
