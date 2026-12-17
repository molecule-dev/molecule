/**
 * Cloudinary image provider for molecule.dev.
 *
 * Processes images on Cloudinary through its REST API (global `fetch` plus
 * `node:crypto` request signing, no SDK): resize, crop, format conversion
 * (WebP and AVIF included), square thumbnails, `q_auto` optimization,
 * metadata, rotation, flip and flop. Each call uploads the buffer, downloads
 * the transformed result from a signed delivery URL, and deletes the upload.
 *
 * @example
 * ```typescript
 * import { readFile, writeFile } from 'node:fs/promises'
 *
 * import { convert, getMetadata, resize, setProvider } from '@molecule/api-image'
 * import { provider } from '@molecule/api-image-cloudinary'
 *
 * // Reads CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on every call.
 * setProvider(provider)
 * const photo = await readFile('photo.jpg')
 * const { width, height } = await getMetadata(photo)
 * console.log(`original: ${width}x${height}`)
 * const avatar = await resize(photo, { width: 256, height: 256, fit: 'cover' })
 * await writeFile('avatar.webp', await convert(avatar, 'webp', 80))
 * ```
 *
 * @remarks
 * - **Every call is several network requests** (upload, download, delete) and
 *   counts against the Cloudinary plan's transformation, storage and bandwidth
 *   quotas. Process an image once when it is uploaded and store the result;
 *   never re-run a transformation on each page view.
 * - **Temporary uploads are private and short-lived.** They use the
 *   `authenticated` delivery type (reachable only through signed URLs) and
 *   are deleted with CDN invalidation once the result is downloaded. A failed
 *   delete is logged and reported as `bond.failure` with operation `destroy`,
 *   and the result is still returned. `createProvider({ deleteAfterProcessing: false })`
 *   keeps them; `createProvider({ folder })` groups them.
 * - **Errors.** A non-2xx answer throws `CloudinaryApiError` (`status`,
 *   `code`, `body`, `operation`). A corrupt or non-image file is rejected by
 *   the upload with status 400. The error is deliberately not tagged with
 *   `statusCode`, so the API answers 500: catch it in the upload handler to
 *   show the user a readable message. A missing credential throws the tagged
 *   `config.notConfigured` error (503) naming the variable.
 * - **Options are validated before any upload.** Dimensions must be positive
 *   integers, `quality` an integer from 1 to 100, `angle` whole degrees, and
 *   colors a hex value, `rgb()`/`rgba()` with commas, or a color name;
 *   anything else throws `RangeError`/`TypeError`.
 * - **Resize.** The default `fit` is `'cover'` (like sharp). One dimension
 *   keeps the aspect ratio. With neither `width` nor `height`, `resize`
 *   returns a copy of the input without calling Cloudinary.
 * - **getMetadata.** `format` uses the core's names (`'jpeg'`, not `'jpg'`).
 *   `hasAlpha` is Cloudinary's `semi_transparent` analysis: true only when
 *   some pixel is not fully opaque. `density` comes from the embedded DPI;
 *   `channels` and `orientation` are not reported.
 * - **Rotation.** Off-axis angles add a bounding box, filled with
 *   `background` when given. Cloudinary downscales an input wider or taller
 *   than 3000 px before rotating it.
 * - **Endpoints and signing.** `CLOUDINARY_BASE_URL` overrides the API host
 *   (upload, destroy); `createProvider({ deliveryBaseUrl })` overrides the
 *   delivery CDN. Delivery URLs are always signed, so environments with strict
 *   transformations enabled work. If the product environment accepts only
 *   SHA-256 signatures, use `createProvider({ signatureAlgorithm: 'sha256' })`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signing.js'
export * from './types.js'
