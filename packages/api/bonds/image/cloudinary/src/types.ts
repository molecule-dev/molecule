/**
 * Cloudinary image provider configuration types.
 *
 * @module
 */

/**
 * Digest used to sign Cloudinary requests and delivery URLs. Cloudinary
 * accepts both unless the product environment was restricted to SHA-256.
 */
export type CloudinarySignatureAlgorithm = 'sha1' | 'sha256'

/**
 * Cloudinary delivery type of the temporary upload. `authenticated` assets are
 * reachable only through signed URLs; `upload` assets are public to anyone who
 * knows the URL.
 */
export type CloudinaryDeliveryType = 'authenticated' | 'upload'

/**
 * The Cloudinary call a failure happened in, as reported to
 * `trackBondFailure` and carried on `CloudinaryApiError`.
 */
export type CloudinaryOperation = 'upload' | 'deliver' | 'destroy'

/**
 * Configuration options for the Cloudinary image provider. Credentials are
 * never passed here: they are read from `CLOUDINARY_CLOUD_NAME`,
 * `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` on every call.
 */
export interface CloudinaryConfig {
  /**
   * Delivery type of the temporary upload. Defaults to `'authenticated'`, so
   * the original and its transformed copies are reachable only through
   * signed URLs.
   */
  deliveryType?: CloudinaryDeliveryType

  /**
   * Base URL of the delivery CDN (no trailing cloud name). Defaults to
   * `CLOUDINARY_DEFAULT_DELIVERY_URL` (`https://res.cloudinary.com`).
   */
  deliveryBaseUrl?: string

  /** Folder the temporary uploads are placed in (for example `'molecule-image'`). */
  folder?: string

  /**
   * Whether to delete the temporary upload (and invalidate its CDN copies)
   * once the result has been downloaded. Defaults to `true`.
   */
  deleteAfterProcessing?: boolean

  /** Digest for request and URL signatures. Defaults to `'sha1'`. */
  signatureAlgorithm?: CloudinarySignatureAlgorithm

  /** Per-request timeout in milliseconds. Defaults to `60000`. */
  timeoutMs?: number
}

/**
 * The parts of a Cloudinary upload response this bond uses.
 */
export interface CloudinaryUploadedImage {
  /** Public ID Cloudinary assigned to the upload (includes any folder prefix). */
  publicId: string

  /** Asset version, used in delivery URLs. */
  version: number

  /** Cloudinary's format name for the original (for example `'jpg'`, `'png'`). */
  format: string

  /** Width of the original in pixels. */
  width: number

  /** Height of the original in pixels. */
  height: number

  /** Size of the stored original in bytes, when reported. */
  bytes: number | undefined

  /** Whether the image has semi-transparent pixels, when Cloudinary reported it (`media_metadata`). */
  semiTransparent: boolean | undefined

  /** Image density in DPI, when the embedded metadata carries a non-zero value. */
  density: number | undefined
}
