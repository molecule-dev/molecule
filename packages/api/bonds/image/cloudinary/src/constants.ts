/**
 * Cloudinary endpoint defaults.
 *
 * @module
 */

/** Cloudinary's REST API base URL (upload, destroy). Override with `CLOUDINARY_BASE_URL`. */
export const CLOUDINARY_DEFAULT_BASE_URL = 'https://api.cloudinary.com'

/** Cloudinary's delivery CDN base URL. Override with the `deliveryBaseUrl` config option. */
export const CLOUDINARY_DEFAULT_DELIVERY_URL = 'https://res.cloudinary.com'

/** Default per-request timeout in milliseconds. */
export const CLOUDINARY_DEFAULT_TIMEOUT_MS = 60_000
