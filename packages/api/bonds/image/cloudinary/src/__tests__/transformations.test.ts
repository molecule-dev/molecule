/**
 * Tests for the Cloudinary transformation builders and their validation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { ImageFormat, ResizeFit } from '@molecule/api-image'

import {
  buildCropTransformation,
  buildOptimizeTransformation,
  buildQualityTransformation,
  buildResizeTransformation,
  buildRotateTransformation,
  buildThumbnailTransformation,
  FLIP_TRANSFORMATION,
  FLOP_TRANSFORMATION,
  formatToExtension,
  normalizeFormat,
  toCloudinaryColor,
} from '../transformations.js'

describe('buildResizeTransformation', () => {
  it.each([
    [{ width: 100, height: 50 }, 'c_fill,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'cover' }, 'c_fill,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'cover', withoutEnlargement: true }, 'c_lfill,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'contain' }, 'c_pad,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'contain', background: '#FFF' }, 'b_rgb:fff,c_pad,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'contain', withoutEnlargement: true }, 'c_lpad,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'inside' }, 'c_fit,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'inside', withoutEnlargement: true }, 'c_limit,h_50,w_100'],
    [{ width: 100, height: 50, fit: 'fill' }, 'c_scale,h_50,w_100'],
    [
      { width: 100, height: 50, fit: 'fill', withoutEnlargement: true },
      'if_w_gte_100_and_h_gte_50/c_scale,h_50,w_100/if_end',
    ],
    [
      { width: 100, height: 50, fit: 'outside' },
      'if_ar_gt_100:50/c_scale,h_50/if_else/c_scale,w_100/if_end',
    ],
    [
      { width: 100, height: 50, fit: 'outside', withoutEnlargement: true },
      'if_ar_gt_100:50/c_limit,h_50/if_else/c_limit,w_100/if_end',
    ],
    [{ width: 40 }, 'c_scale,w_40'],
    [{ height: 15, fit: 'cover' }, 'c_scale,h_15'],
    [{ height: 15, withoutEnlargement: true }, 'c_limit,h_15'],
  ] as const)('maps %o to %s', (options, expected) => {
    expect(buildResizeTransformation(options)).toBe(expected)
  })

  it('ignores the background for fits that never pad', () => {
    expect(buildResizeTransformation({ width: 10, height: 10, background: 'red' })).toBe(
      'c_fill,h_10,w_10',
    )
  })

  it('returns undefined when neither dimension is set', () => {
    expect(buildResizeTransformation({})).toBeUndefined()
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100,e_blur' as unknown as number])(
    'rejects the width %s',
    (width) => {
      expect(() => buildResizeTransformation({ width })).toThrow(RangeError)
    },
  )

  it('rejects an invalid height even without a width', () => {
    expect(() => buildResizeTransformation({ height: 0 })).toThrow(
      'Cloudinary resize height must be an integer of at least 1 (got 0).',
    )
  })

  it('rejects an unknown fit', () => {
    expect(() =>
      buildResizeTransformation({ width: 1, height: 1, fit: 'stretch' as ResizeFit }),
    ).toThrow(TypeError)
  })

  it('validates options even when no dimension is set', () => {
    expect(() => buildResizeTransformation({ background: 'url(x)' })).toThrow(TypeError)
  })
})

describe('buildCropTransformation', () => {
  it('writes a top-left anchored crop', () => {
    expect(buildCropTransformation({ left: 10, top: 20, width: 30, height: 40 })).toBe(
      'c_crop,h_40,w_30,x_10,y_20',
    )
  })

  it('accepts zero offsets', () => {
    expect(buildCropTransformation({ left: 0, top: 0, width: 1, height: 1 })).toBe(
      'c_crop,h_1,w_1,x_0,y_0',
    )
  })

  it.each([
    [{ left: -1, top: 0, width: 1, height: 1 }, 'crop left'],
    [{ left: 0, top: 0.5, width: 1, height: 1 }, 'crop top'],
    [{ left: 0, top: 0, width: 0, height: 1 }, 'crop width'],
    [{ left: 0, top: 0, width: 1, height: -3 }, 'crop height'],
  ])('rejects %o', (options, label) => {
    expect(() => buildCropTransformation(options)).toThrow(label)
  })
})

describe('buildThumbnailTransformation', () => {
  it('fills a centred square', () => {
    expect(buildThumbnailTransformation(64)).toBe('c_fill,h_64,w_64')
  })

  it('rejects a non-integer size', () => {
    expect(() => buildThumbnailTransformation(1.5)).toThrow(RangeError)
  })
})

describe('buildQualityTransformation', () => {
  it('is empty without a quality', () => {
    expect(buildQualityTransformation(undefined)).toBe('')
  })

  it.each([1, 75, 100])('writes q_%s', (quality) => {
    expect(buildQualityTransformation(quality)).toBe(`q_${quality}`)
  })

  it.each([0, 101, 50.5])('rejects %s', (quality) => {
    expect(() => buildQualityTransformation(quality)).toThrow(
      `Cloudinary quality must be an integer from 1 to 100 (got ${quality}).`,
    )
  })
})

describe('buildOptimizeTransformation', () => {
  it.each([
    [{}, 'q_auto'],
    [{ quality: 70 }, 'q_70'],
    [{ stripMetadata: true, progressive: false }, 'q_auto'],
    [{ stripMetadata: false }, 'fl_keep_iptc,q_auto'],
    [{ progressive: true }, 'fl_progressive,q_auto'],
    [{ stripMetadata: false, progressive: true, quality: 60 }, 'fl_keep_iptc.progressive,q_60'],
  ])('maps %o to %s', (options, expected) => {
    expect(buildOptimizeTransformation(options)).toBe(expected)
  })

  it('rejects an out-of-range quality', () => {
    expect(() => buildOptimizeTransformation({ quality: 0 })).toThrow(RangeError)
  })
})

describe('buildRotateTransformation', () => {
  it.each([
    [90, 'a_90'],
    [-90, 'a_270'],
    [450, 'a_90'],
    [360, 'a_0'],
  ])('normalizes %s degrees to %s', (angle, expected) => {
    expect(buildRotateTransformation({ angle })).toBe(expected)
  })

  it('fills the corners with a no-op pad when a background is given', () => {
    expect(buildRotateTransformation({ angle: 45, background: 'rgb(255, 0, 0)' })).toBe(
      'a_45/b_rgb:ff0000,c_pad,w_1.0',
    )
  })

  it.each([12.5, Number.NaN])('rejects the angle %s', (angle) => {
    expect(() => buildRotateTransformation({ angle })).toThrow(
      'Cloudinary rotation angle must be a whole number of degrees',
    )
  })
})

describe('flip and flop', () => {
  it('mirror vertically and horizontally', () => {
    expect(FLIP_TRANSFORMATION).toBe('a_vflip')
    expect(FLOP_TRANSFORMATION).toBe('a_hflip')
  })
})

describe('toCloudinaryColor', () => {
  it.each([
    ['#FFF', 'rgb:fff'],
    ['#ffff', 'rgb:ffff'],
    ['#1a2b3c', 'rgb:1a2b3c'],
    ['#ffffff80', 'rgb:ffffff80'],
    ['rgb(255, 0, 16)', 'rgb:ff0010'],
    ['rgba(0, 0, 0, 0.5)', 'rgb:00000080'],
    ['rgba(0,0,0,1)', 'rgb:000000ff'],
    [' White ', 'white'],
    ['transparent', 'transparent'],
  ])('converts %s to %s', (color, expected) => {
    expect(toCloudinaryColor(color)).toBe(expected)
  })

  it.each([
    '#12345',
    'rgb(256, 0, 0)',
    'rgba(0, 0, 0, 2)',
    'rgb(0 0 0)',
    'red;e_blur',
    'red,e_blur',
    '',
  ])('rejects %j', (color) => {
    expect(() => toCloudinaryColor(color)).toThrow(TypeError)
  })
})

describe('formats', () => {
  it.each([
    ['jpeg', 'jpg'],
    ['png', 'png'],
    ['webp', 'webp'],
    ['avif', 'avif'],
    ['gif', 'gif'],
    ['tiff', 'tiff'],
  ] as const)('delivers %s as .%s', (format, extension) => {
    expect(formatToExtension(format)).toBe(extension)
  })

  it.each(['bmp', 'constructor'])('rejects the format %s', (format) => {
    expect(() => formatToExtension(format as ImageFormat)).toThrow(
      `Cloudinary cannot produce the "${format}" format.`,
    )
  })

  it.each([
    ['JPG', 'jpeg'],
    ['jpe', 'jpeg'],
    ['jpeg', 'jpeg'],
    ['tif', 'tiff'],
    ['webp', 'webp'],
  ])('normalizes %s to %s', (format, expected) => {
    expect(normalizeFormat(format)).toBe(expected)
  })
})
