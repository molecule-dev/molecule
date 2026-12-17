/**
 * Builds Cloudinary URL transformation strings from the core image options.
 *
 * Every number and color is validated before it is written: these values
 * often come from request input and become part of a signed delivery URL, so
 * a value such as `'100,e_blur'` must never reach it. Validation runs before
 * any network call, so a bad option costs no upload.
 *
 * @module
 */

import type {
  CropOptions,
  ImageFormat,
  OptimizeOptions,
  ResizeFit,
  ResizeOptions,
  RotateOptions,
} from '@molecule/api-image'

/** Delivery-URL extension for each core output format. */
const EXTENSIONS: Readonly<Record<ImageFormat, string>> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  avif: 'avif',
  gif: 'gif',
  tiff: 'tiff',
}

/** Resize fit modes the core interface defines. */
const FITS: readonly ResizeFit[] = ['cover', 'contain', 'fill', 'inside', 'outside']

/** Vertical mirror (top to bottom) — the core `flip`. */
export const FLIP_TRANSFORMATION = 'a_vflip'

/** Horizontal mirror (left to right) — the core `flop`. */
export const FLOP_TRANSFORMATION = 'a_hflip'

/**
 * Returns the delivery-URL extension for a core output format.
 *
 * @param format - The requested output format.
 * @returns The extension Cloudinary delivers that format under (`jpeg` → `jpg`).
 * @throws {TypeError} If the format is not one of the core `ImageFormat` values.
 */
export const formatToExtension = (format: ImageFormat): string => {
  if (!Object.hasOwn(EXTENSIONS, format)) {
    throw new TypeError(
      `Cloudinary cannot produce the "${String(format)}" format. Supported formats: ${Object.keys(EXTENSIONS).join(', ')}.`,
    )
  }
  return EXTENSIONS[format]
}

/**
 * Maps Cloudinary's format name to the core's naming (`jpg` → `jpeg`, `tif` → `tiff`).
 *
 * @param format - The format Cloudinary reported.
 * @returns The lowercase format name in the core's vocabulary.
 */
export const normalizeFormat = (format: string): string => {
  const lower = format.toLowerCase()
  if (lower === 'jpg' || lower === 'jpe') return 'jpeg'
  if (lower === 'tif') return 'tiff'
  return lower
}

/**
 * Checks that a value is an integer within a range.
 *
 * @param value - The value to check.
 * @param label - What the value is, for the error message.
 * @param min - Smallest allowed value.
 * @param max - Largest allowed value.
 * @returns The value, typed as a number.
 * @throws {RangeError} If the value is not an integer from `min` to `max`.
 */
const assertInteger = (value: unknown, label: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`
    throw new RangeError(`Cloudinary ${label} must be an integer ${range} (got ${String(value)}).`)
  }
  return value
}

/**
 * Checks a pixel dimension (width, height, size).
 *
 * @param value - The value to check.
 * @param label - What the value is, for the error message.
 * @returns The value as a positive integer.
 * @throws {RangeError} If the value is not a positive integer.
 */
const assertDimension = (value: unknown, label: string): number =>
  assertInteger(value, label, 1, Number.MAX_SAFE_INTEGER)

/**
 * Checks a pixel offset (crop left/top).
 *
 * @param value - The value to check.
 * @param label - What the value is, for the error message.
 * @returns The value as a non-negative integer.
 * @throws {RangeError} If the value is not a non-negative integer.
 */
const assertOffset = (value: unknown, label: string): number =>
  assertInteger(value, label, 0, Number.MAX_SAFE_INTEGER)

/**
 * Checks a quality percentage.
 *
 * @param value - The value to check.
 * @returns The value as an integer from 1 to 100.
 * @throws {RangeError} If the value is not an integer from 1 to 100.
 */
const assertQuality = (value: unknown): number => assertInteger(value, 'quality', 1, 100)

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`. */
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/

/** `rgb(r, g, b)` or `rgba(r, g, b, a)` with 0–255 channels and a 0–1 alpha. */
const RGB_FUNCTION =
  /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(\d*\.?\d+)\s*)?\)$/

/** A named color such as `white` or `transparent`. */
const NAMED_COLOR = /^[a-z]+$/

/**
 * Converts a CSS color string to Cloudinary's color syntax.
 *
 * @param color - A hex color (`#fff`, `#ffffff80`), `rgb()`/`rgba()` with comma-separated values, or a named color.
 * @returns The Cloudinary color value (`rgb:ffffff80`, `white`).
 * @throws {TypeError} If the color is in any other form.
 */
export const toCloudinaryColor = (color: string): string => {
  const value = typeof color === 'string' ? color.trim().toLowerCase() : ''
  const hex = HEX_COLOR.exec(value)
  if (hex) return `rgb:${hex[1]}`
  const rgb = RGB_FUNCTION.exec(value)
  if (rgb) {
    const channels = [rgb[1], rgb[2], rgb[3]].map(Number)
    const alpha = rgb[4] === undefined ? undefined : Number(rgb[4])
    if (channels.every((channel) => channel <= 255) && (alpha === undefined || alpha <= 1)) {
      const bytes = alpha === undefined ? channels : [...channels, Math.round(alpha * 255)]
      return `rgb:${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
    }
  }
  if (NAMED_COLOR.test(value)) return value
  throw new TypeError(
    `Cloudinary cannot use the color "${String(color)}". Use a hex color (#rrggbb or #rrggbbaa), rgb()/rgba() with comma-separated values, or a named color.`,
  )
}

/**
 * Joins transformation parameters into one component, sorted by name the way
 * Cloudinary's SDKs write them (`c_fill,h_100,w_200`). Undefined values are skipped.
 *
 * @param params - Parameter values by Cloudinary parameter name.
 * @returns The comma-separated component.
 */
const component = (params: Readonly<Record<string, string | number | undefined>>): string =>
  Object.keys(params)
    .sort()
    .flatMap((key) => {
      const value = params[key]
      return value === undefined ? [] : [`${key}_${value}`]
    })
    .join(',')

/**
 * Builds the transformation for a resize. One dimension scales and keeps the
 * aspect ratio. Two dimensions follow `fit` (default `'cover'`):
 * `cover` → `c_fill`, `contain` → `c_pad` (with `background`), `fill` →
 * `c_scale` (stretch), `inside` → `c_fit`, and `outside` → a conditional on
 * the image's aspect ratio that scales the shorter side to its target.
 * `withoutEnlargement` uses Cloudinary's limit modes (`c_lfill`, `c_lpad`,
 * `c_limit`); for `fill` it leaves an image smaller than the target unchanged.
 *
 * @param options - The core resize options.
 * @returns The transformation, or `undefined` when neither width nor height is set.
 * @throws {RangeError} If a dimension is not a positive integer.
 * @throws {TypeError} If `fit` or `background` is not supported.
 */
export const buildResizeTransformation = (options: ResizeOptions): string | undefined => {
  const width =
    options.width === undefined ? undefined : assertDimension(options.width, 'resize width')
  const height =
    options.height === undefined ? undefined : assertDimension(options.height, 'resize height')
  const fit = options.fit ?? 'cover'
  if (!FITS.includes(fit)) {
    throw new TypeError(
      `Cloudinary cannot resize with fit "${String(fit)}". Supported fits: ${FITS.join(', ')}.`,
    )
  }
  const background =
    options.background === undefined ? undefined : toCloudinaryColor(options.background)
  const limit = options.withoutEnlargement === true

  if (width === undefined && height === undefined) return undefined
  if (width === undefined || height === undefined) {
    return component({ c: limit ? 'limit' : 'scale', h: height, w: width })
  }

  switch (fit) {
    case 'cover':
      return component({ c: limit ? 'lfill' : 'fill', h: height, w: width })
    case 'contain':
      return component({ b: background, c: limit ? 'lpad' : 'pad', h: height, w: width })
    case 'inside':
      return component({ c: limit ? 'limit' : 'fit', h: height, w: width })
    case 'fill': {
      const stretch = component({ c: 'scale', h: height, w: width })
      return limit ? `if_w_gte_${width}_and_h_gte_${height}/${stretch}/if_end` : stretch
    }
    case 'outside': {
      const mode = limit ? 'limit' : 'scale'
      return (
        `if_ar_gt_${width}:${height}/${component({ c: mode, h: height })}` +
        `/if_else/${component({ c: mode, w: width })}/if_end`
      )
    }
  }
}

/**
 * Builds the transformation for a crop (`c_crop` with top-left offsets).
 *
 * @param options - The crop region.
 * @returns The transformation.
 * @throws {RangeError} If an offset is negative or a size is not a positive integer.
 */
export const buildCropTransformation = (options: CropOptions): string =>
  component({
    c: 'crop',
    h: assertDimension(options.height, 'crop height'),
    w: assertDimension(options.width, 'crop width'),
    x: assertOffset(options.left, 'crop left'),
    y: assertOffset(options.top, 'crop top'),
  })

/**
 * Builds the transformation for a square, centre-cropped thumbnail.
 *
 * @param size - The thumbnail side length in pixels.
 * @returns The transformation.
 * @throws {RangeError} If the size is not a positive integer.
 */
export const buildThumbnailTransformation = (size: number): string => {
  const side = assertDimension(size, 'thumbnail size')
  return component({ c: 'fill', h: side, w: side })
}

/**
 * Builds the quality transformation for a format conversion.
 *
 * @param quality - Optional quality percentage.
 * @returns `q_<quality>`, or an empty string when no quality was given.
 * @throws {RangeError} If the quality is not an integer from 1 to 100.
 */
export const buildQualityTransformation = (quality: number | undefined): string =>
  quality === undefined ? '' : component({ q: assertQuality(quality) })

/**
 * Builds the transformation for an optimization: `q_auto` unless a quality is
 * given, `fl_keep_iptc` when `stripMetadata` is `false` (Cloudinary strips
 * metadata from transformed images by default), and `fl_progressive` when
 * `progressive` is `true`.
 *
 * @param options - The core optimization options.
 * @returns The transformation.
 * @throws {RangeError} If the quality is not an integer from 1 to 100.
 */
export const buildOptimizeTransformation = (options: OptimizeOptions): string => {
  const quality = options.quality === undefined ? 'auto' : assertQuality(options.quality)
  const flags = [
    options.stripMetadata === false ? 'keep_iptc' : undefined,
    options.progressive === true ? 'progressive' : undefined,
  ].filter((flag): flag is string => flag !== undefined)
  return component({ fl: flags.length > 0 ? flags.join('.') : undefined, q: quality })
}

/**
 * Builds the transformation for a clockwise rotation. The angle is normalized
 * to 0–359. With a background, a no-op pad (`b_<color>,c_pad,w_1.0`) fills
 * the corners an off-axis rotation adds — Cloudinary's documented way to
 * apply a background reliably.
 *
 * @param options - The rotation angle (integer degrees) and optional background.
 * @returns The transformation.
 * @throws {RangeError} If the angle is not an integer.
 * @throws {TypeError} If the background color is not supported.
 */
export const buildRotateTransformation = (options: RotateOptions): string => {
  const angle: unknown = options.angle
  if (typeof angle !== 'number' || !Number.isSafeInteger(angle)) {
    throw new RangeError(
      `Cloudinary rotation angle must be a whole number of degrees (got ${String(angle)}).`,
    )
  }
  const background =
    options.background === undefined ? undefined : toCloudinaryColor(options.background)
  const rotation = component({ a: ((angle % 360) + 360) % 360 })
  return background === undefined
    ? rotation
    : `${rotation}/${component({ b: background, c: 'pad', w: '1.0' })}`
}
