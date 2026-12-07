/**
 * Pure-function PPTX serializer for molecule.dev. Takes a {@link Deck}
 * description and produces a `.pptx` `Buffer` (a ZIP of OOXML parts).
 *
 * Powered by `pptxgenjs` under the hood — the library handles the OOXML
 * plumbing (Content_Types, relationships, slide XML, chart XML, embedded
 * media). This module is the framework-neutral wrapper that:
 *
 * 1. Normalizes the `Deck` shape (defaults, layout selection, image sources
 *    turned into bytes).
 * 2. Maps molecule's element types to pptxgenjs calls.
 * 3. Returns a Node `Buffer` regardless of platform — pptxgenjs in Node
 *    yields a `Buffer`, but in older builds it returned `string` for
 *    `'nodebuffer'`, so we normalize.
 *
 * @module
 */

import * as PptxGenJS from 'pptxgenjs'

import { assertSafeImageFormat, sniffImageMime } from './imageSafety.js'
import type {
  ChartElement,
  Deck,
  ExportPptxOptions,
  ExportPptxResult,
  ImageElement,
  ShapeElement,
  Slide,
  SlideElement,
  TextElement,
  TextStyle,
} from './types.js'

// NodeNext wraps the CJS declaration in a synthetic default.
type PptxConstructor = (typeof PptxGenJS.default)['default']
type PptxLayoutSettable = InstanceType<PptxConstructor>
type PptxSlide = ReturnType<PptxLayoutSettable['addSlide']>

/** How an image's `src` becomes image bytes — see `ExportPptxOptions.resolveImage`. */
type ResolveImage = NonNullable<ExportPptxOptions['resolveImage']>

/** What {@link ResolveImage} may return. */
type ResolvedImage = Awaited<ReturnType<ResolveImage>>

/** Recognize the constructor exposed by the SDK's ESM entry point. */
function isPptxConstructor(value: unknown): value is PptxConstructor {
  if (typeof value !== 'function') return false
  const prototype: unknown = value.prototype
  return (
    !!prototype &&
    typeof prototype === 'object' &&
    'addSlide' in prototype &&
    typeof prototype.addSlide === 'function' &&
    'write' in prototype &&
    typeof prototype.write === 'function'
  )
}

const PPTX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation' as const

/**
 * Serialize a {@link Deck} into a `.pptx` `Buffer`.
 *
 * @param deck - The deck description (slides + metadata).
 * @param options - Optional export tweaks: a filename override, and
 *   {@link ExportPptxOptions.resolveImage} for images that name a `src`.
 * @returns A {@link ExportPptxResult} with the buffer, suggested filename,
 *   and the canonical PPTX MIME type.
 * @throws {Error} When an image names a `src` and no `resolveImage` was given, when an
 *   image is in a refused format, or when the deck is malformed.
 */
export async function exportPptx(
  deck: Deck,
  options: ExportPptxOptions = {},
): Promise<ExportPptxResult> {
  if (!deck || !Array.isArray(deck.slides)) {
    throw new TypeError('exportPptx: deck.slides must be an array')
  }

  const PptxGenJSDefault: unknown = PptxGenJS.default
  if (!isPptxConstructor(PptxGenJSDefault)) {
    throw new TypeError('pptxgenjs did not export a presentation constructor')
  }
  const pptx = new PptxGenJSDefault()

  // Apply deck-level metadata.
  if (deck.title) pptx.title = deck.title
  if (deck.author) pptx.author = deck.author
  if (deck.subject) pptx.subject = deck.subject
  if (deck.company) pptx.company = deck.company

  // Pick layout from the first slide that specifies one. Default 16:9.
  const layoutHint = deck.slides.find((s) => s.layout)?.layout ?? 'widescreen'
  pptx.layout = layoutHint === 'standard' ? 'LAYOUT_4x3' : 'LAYOUT_WIDE'

  for (const slide of deck.slides) {
    await addSlide(pptx, slide, options.resolveImage)
  }

  const filename = sanitizeFilename(options.filename ?? deck.title ?? 'deck')

  // pptxgenjs returns Buffer for 'nodebuffer' in Node, but its TS types are
  // permissive — normalize defensively.
  const raw = await pptx.write({ outputType: 'nodebuffer' })
  const buffer = toBuffer(raw)

  return {
    buffer,
    filename,
    contentType: PPTX_CONTENT_TYPE,
  }
}

/**
 * Add a single {@link Slide} to the pptxgenjs presentation. Exported for
 * tests; not part of the public API surface.
 * @param pptx
 * @param slide
 * @param resolveImage - The app's way of turning an image `src` into bytes.
 */
async function addSlide(
  pptx: PptxLayoutSettable,
  slide: Slide,
  resolveImage: ResolveImage | undefined,
): Promise<void> {
  const s = pptx.addSlide()

  if (slide.background) {
    s.background = { color: stripHash(slide.background) }
  }
  if (slide.notes) {
    s.addNotes(slide.notes)
  }

  for (const element of slide.elements ?? []) {
    await addElement(s, element, resolveImage)
  }
}

/**
 * Dispatch one element onto the slide.
 * @param slide
 * @param element
 * @param resolveImage - The app's way of turning an image `src` into bytes.
 */
async function addElement(
  slide: PptxSlide,
  element: SlideElement,
  resolveImage: ResolveImage | undefined,
): Promise<void> {
  switch (element.kind) {
    case 'text':
      addText(slide, element)
      break
    case 'image':
      await addImage(slide, element, resolveImage)
      break
    case 'shape':
      addShape(slide, element)
      break
    case 'chart':
      addChart(slide, element)
      break
    default: {
      // Exhaustiveness guard — narrows to never if all kinds handled.
      const _exhaustive: never = element
      throw new Error(`Unknown element kind: ${JSON.stringify(_exhaustive)}`)
    }
  }
}

/**
 * Render a text element onto a slide, splitting body newlines into paragraph runs.
 * @param slide
 * @param element
 */
function addText(slide: PptxSlide, element: TextElement): void {
  // Split body on newlines into paragraph runs so multi-line text renders
  // as separate paragraphs (matching most editor expectations).
  const paragraphs = element.body.split('\n').map((line, i, arr) => ({
    text: line,
    options: i < arr.length - 1 ? { breakLine: true } : {},
  }))

  slide.addText(paragraphs, {
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    ...textStyleToPptx(element),
  })
}

/**
 * Render an image element onto a slide, as bytes in a `data:` URI.
 *
 * pptxgenjs is never handed a path. Given one it reads it from the filesystem,
 * or fetches it over HTTPS, and embeds whatever comes back in the deck. A deck
 * can come from a request body, so that handed the caller any file the server
 * could read, and the response of any HTTPS endpoint it could reach, inside
 * the `.pptx`. An image that names a `src` goes through the app's
 * `resolveImage` instead, and what it returns is checked like any other image.
 *
 * @param slide
 * @param element
 * @param resolveImage - The app's way of turning an image `src` into bytes.
 */
async function addImage(
  slide: PptxSlide,
  element: ImageElement,
  resolveImage: ResolveImage | undefined,
): Promise<void> {
  const sources = [element.src, element.data, element.buffer].filter((v) => v !== undefined)
  if (sources.length === 0) {
    throw new Error('image element requires one of: src, data, buffer')
  }
  if (sources.length > 1) {
    throw new Error('image element accepts only one of: src, data, buffer')
  }

  const opts: Record<string, unknown> = {
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    altText: element.altText,
  }

  if (element.src !== undefined) {
    if (!resolveImage) {
      throw new Error(
        'image element has only `src`, which names a file or a URL. Send the image as `data` ' +
          'or `buffer`, or pass options.resolveImage to say how a src becomes image bytes: the ' +
          'export does not read files or fetch URLs on its own.',
      )
    }
    opts['data'] = resolveImageDataUri(element, await resolveImage(element.src, element))
  } else if (element.data !== undefined) {
    opts['data'] = checkedImageDataUri(normalizeImageDataUri(element.data))
  } else if (element.buffer !== undefined) {
    const mime = element.mimeType ?? 'image/png'
    assertSafeImageFormat({
      // Sniff the real bytes: a caller can declare `image/png` over HEIF.
      bytes: element.buffer.subarray(0, 64),
      mimeType: mime,
    })
    opts['data'] = `data:${mime};base64,${element.buffer.toString('base64')}`
  }

  slide.addImage(opts)
}

/**
 * Turn what a resolver returned for an image `src` into a checked `data:` URI.
 *
 * A `data:` URI is checked by its bytes. Raw bytes are labelled by the format
 * those bytes show, or by the element's `mimeType` when they show none of the
 * known ones, and refused when neither tells.
 *
 * @param element - The image element the `src` came from.
 * @param resolved - What the resolver returned.
 * @returns The `data:` URI to hand to pptxgenjs.
 */
function resolveImageDataUri(element: ImageElement, resolved: ResolvedImage): string {
  if (typeof resolved === 'string') {
    const normalized = normalizeImageDataUri(resolved)
    if (!/^data:image\/[\w.+-]+;base64,/i.test(normalized)) {
      throw new TypeError('resolveImage must return image bytes or an image data URI')
    }
    return checkedImageDataUri(normalized)
  }
  const head = resolved.subarray(0, 64)
  assertSafeImageFormat({ bytes: head, mimeType: element.mimeType })
  const mime = sniffImageMime(resolved.subarray(0, 256)) ?? element.mimeType
  if (!mime) {
    throw new Error(
      'could not tell the image format of the resolved `src`: its bytes are not PNG, JPEG, GIF, ' +
        'WebP, BMP or SVG. Return image bytes, or set the element’s mimeType.',
    )
  }
  return `data:${mime};base64,${Buffer.from(resolved).toString('base64')}`
}

/**
 * Check a `data:` URI by its bytes, as the format its own type declares, and
 * refuse the formats `image-size` cannot measure safely.
 *
 * @param dataUri - A normalized `data:` URI carrying base64.
 * @returns The same URI.
 */
function checkedImageDataUri(dataUri: string): string {
  const base64 = dataUri.slice(dataUri.indexOf(',') + 1)
  assertSafeImageFormat({
    // Sniff the real bytes: a caller can declare `image/png` over HEIF.
    bytes: Buffer.from(base64.slice(0, 128), 'base64'),
    mimeType: /^data:([^;,]+)/.exec(dataUri)?.[1],
  })
  return dataUri
}

/**
 * Render a shape element (rect, ellipse, line, etc.) onto a slide with optional fill and border.
 * @param slide
 * @param element
 */
function addShape(slide: PptxSlide, element: ShapeElement): void {
  const shapeType = mapShape(element.shape)
  const opts: Record<string, unknown> = {
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
  }
  if (element.fill) opts['fill'] = { color: stripHash(element.fill) }
  if (element.line) {
    opts['line'] = {
      color: stripHash(element.line),
      width: element.lineWidth ?? 1,
    }
  } else if (element.lineWidth !== undefined) {
    // lineWidth without a color — fall back to black.
    opts['line'] = { color: '000000', width: element.lineWidth }
  }
  if (element.shape === 'roundedRect' && element.rectRadius !== undefined) {
    opts['rectRadius'] = element.rectRadius
  }
  slide.addShape(shapeType, opts)
}

/**
 * Render a chart element (bar, line, pie) onto a slide using pptxgenjs series data.
 * @param slide
 * @param element
 */
function addChart(slide: PptxSlide, element: ChartElement): void {
  const chartType = mapChart(element.chart)
  // pptxgenjs expects: [{ name, labels, values }]
  const data = element.series.map((s) => ({
    name: s.name,
    labels: s.data.map((d) => d.label),
    values: s.data.map((d) => d.value),
  }))

  const opts: Record<string, unknown> = {
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    showLegend: element.showLegend !== undefined ? element.showLegend : element.series.length > 1,
  }
  if (element.title) {
    opts['showTitle'] = true
    opts['title'] = element.title
  }

  slide.addChart(chartType, data, opts)
}

/**
 * Map a molecule shape kind string to the corresponding pptxgenjs shape name.
 * @param kind
 */
function mapShape(kind: ShapeElement['shape']): Parameters<PptxSlide['addShape']>[0] {
  switch (kind) {
    case 'rect':
      return 'rect'
    case 'roundedRect':
      return 'roundRect'
    case 'ellipse':
      return 'ellipse'
    case 'line':
      return 'line'
  }
}

/**
 * Map a molecule chart kind string to the corresponding pptxgenjs chart type name.
 * @param kind
 */
function mapChart(kind: ChartElement['chart']): Parameters<PptxSlide['addChart']>[0] {
  switch (kind) {
    case 'bar':
      return 'bar'
    case 'line':
      return 'line'
    case 'pie':
      return 'pie'
  }
}

/**
 * Convert a molecule {@link TextStyle} to a flat pptxgenjs text-options object.
 * @param style
 */
function textStyleToPptx(style: TextStyle): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (style.fontFace) out['fontFace'] = style.fontFace
  if (style.fontSize !== undefined) out['fontSize'] = style.fontSize
  if (style.color) out['color'] = stripHash(style.color)
  if (style.bold !== undefined) out['bold'] = style.bold
  if (style.italic !== undefined) out['italic'] = style.italic
  if (style.underline !== undefined) {
    out['underline'] = style.underline ? { style: 'sng' } : { style: 'none' }
  }
  if (style.align) out['align'] = style.align
  if (style.valign) out['valign'] = style.valign
  return out
}

/**
 * Strip a leading `#` from a CSS hex color string so pptxgenjs receives bare hex.
 * @param color
 */
function stripHash(color: string): string {
  return color.startsWith('#') ? color.slice(1) : color
}

/**
 * Normalize an image `data` field to a `data:` URI form. Accepts either
 * a bare `image/png;base64,...` (pptxgenjs's documented shape) or a full
 * `data:image/png;base64,...` (more common in the wild).
 * @param value
 */
function normalizeImageDataUri(value: string): string {
  if (value.startsWith('data:')) return value
  return `data:${value}`
}

/**
 * Sanitize a string for use as a filename (no path separators, no control
 * characters). Always returns a non-empty string ending in `.pptx`.
 * @param name
 */
function sanitizeFilename(name: string): string {
  // Strip control chars (NUL–US, DEL) plus the standard set of filename-
  // illegal punctuation; collapse runs of whitespace.
  let cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) cleaned = 'deck'
  if (!/\.pptx$/i.test(cleaned)) cleaned += '.pptx'
  return cleaned
}

/**
 * Coerce the raw output of `pptxgenjs.write()` to a Node `Buffer`, handling all known return shapes.
 * @param value
 */
function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'binary')
  if (
    value &&
    typeof value === 'object' &&
    'arrayBuffer' in value &&
    typeof (value as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer === 'function'
  ) {
    // Blob — but we asked for nodebuffer, so this branch is defensive.
    throw new TypeError('exportPptx: pptxgenjs returned a Blob; expected Buffer/Uint8Array/string')
  }
  throw new TypeError(`exportPptx: unexpected pptxgenjs output of type ${typeof value}`)
}

export { PPTX_CONTENT_TYPE, sanitizeFilename }
