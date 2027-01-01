/**
 * Markdown provider implemented against `marked`: CommonMark + GFM parsed to
 * an HTML string, synchronously, with no DOM and no framework, so the same
 * provider serves a browser preview and a Node build step (a static site
 * generator rendering posts at build time).
 *
 * Sanitization is by construction rather than by a DOM sanitizer: with
 * `sanitize` on (the default) every raw HTML token in the source is escaped
 * to inert text, and link/image URLs {@link isSafeMarkdownUrl} refuses render
 * as their link or alt text instead of an element. A `javascript:` or
 * `vbscript:` URL is refused even with `sanitize: false`, which otherwise
 * passes raw HTML and any other scheme through.
 *
 * `elementAttributes` adds extra attributes to rendered elements; the option
 * is validated before anything renders, so a refused attribute throws.
 *
 * @module
 */

import {
  Marked,
  type MarkedExtension,
  Renderer,
  type RendererThis,
  type Token,
  type Tokens,
  type TokensList,
} from 'marked'
import markedFootnote from 'marked-footnote'

import { I18nError, t } from '@molecule/app-i18n'
import {
  checkElementAttributes,
  createHeadingSlugger,
  escapeAttributeValue,
  isRefusedMarkdownUrl,
  isSafeMarkdownUrl,
  type MarkdownElement,
  type MarkdownOptions,
  type RenderedMarkdown,
  type TocEntry,
} from '@molecule/app-markdown'

import type {
  MarkdownBlock,
  MarkdownBlockKind,
  MarkdownBlockPiece,
  MarkdownBlockPieceKind,
  MarkdownPieceAttributeMap,
  MarkdownPieceAttributes,
  MarkedConfig,
  MarkedProvider,
  MarkedRenderOptions,
  ParsedMarkdownBlocks,
} from './types.js'

export type {
  MarkdownBlock,
  MarkdownBlockKind,
  MarkdownBlockPiece,
  MarkdownBlockPieceKind,
  ParsedMarkdownBlocks,
} from './types.js'

// ---------------------------------------------------------------------------
// Escaping, slugs, URLs
// ---------------------------------------------------------------------------

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * Escapes text for safe inclusion in HTML.
 *
 * @param text - Raw text.
 * @returns The escaped text.
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch)
}

/**
 * Generates a URL-friendly slug from heading text: lowercase, letters,
 * digits, hyphens; whitespace becomes a single hyphen.
 *
 * @param text - Heading text.
 * @returns The slug, or `section` when the text has no letters or digits.
 * @deprecated Use `createHeadingSlugger()` from `@molecule/app-markdown`; this
 * wrapper keeps the name for existing callers.
 */
export function slugify(text: string): string {
  return createHeadingSlugger()(text)
}

/**
 * Decides whether a link or image URL is safe to emit. Relative URLs,
 * fragments and the allowed schemes pass; anything with another scheme
 * (`javascript:`, `data:`, `vbscript:`, `file:`, …) does not.
 *
 * @param href - The URL from the markdown source.
 * @returns `true` when the URL may be emitted as-is.
 * @deprecated Use `isSafeMarkdownUrl` from `@molecule/app-markdown`; this
 * wrapper keeps the name for existing callers.
 */
export function isSafeUrl(href: string): boolean {
  return isSafeMarkdownUrl(href)
}

/**
 * Percent-encodes the spaces in a link or image URL, so a destination written
 * with an angle bracket (`[a](<https://x.com/a b>)`) emits a valid URL.
 *
 * @param href - The URL from the markdown source.
 * @returns The URL with each space encoded as `%20`.
 */
function encodeUrl(href: string): string {
  return href.replace(/ /g, '%20')
}

interface NormalizedBasePath {
  /** Canonical base path without trailing slash (e.g. `'/blog'` or `'/team/docs'`), or `''` for root. */
  prefix: string
  /** Decoded path segments of the normalized base path (e.g. `['team', 'docs']`). */
  segments: readonly string[]
}

const ROOT_BASE_PATH: NormalizedBasePath = { prefix: '', segments: [] }

/**
 * Decodes a single URL path segment and refuses malformed percent-encoding or
 * encoded path separators (`/` or `\`).
 *
 * @param segment - One raw path segment.
 * @returns The decoded segment, or `null` when invalid.
 */
function decodePathSegmentStrict(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment)
    if (decoded.includes('/') || decoded.includes('\\')) return null
    return decoded
  } catch (_error) {
    return null
  }
}

/**
 * Normalizes an optional deployment `basePath` (such as `'/docs/'`, `'/team/blog'`,
 * or `'/my docs/'`) into a canonical URL-encoded prefix without trailing slash.
 * Rejects schemes, protocol-relative prefixes, control characters, backslashes,
 * malformed percent-encoding, and dot or traversal segments.
 *
 * @param raw - The configured `basePath` string, if any.
 * @returns The normalized prefix and decoded segments, or an empty prefix for root.
 */
function normalizeMarkdownBasePath(raw: string | undefined): NormalizedBasePath {
  const cleaned = (raw ?? '').trim()
  if (!cleaned || cleaned === '/') return ROOT_BASE_PATH
  if ([...cleaned].some((ch) => ch.charCodeAt(0) < 32 || ch === '\\')) {
    throw new Error(
      `Invalid markdown basePath "${cleaned}": control characters and backslashes are not allowed`,
    )
  }
  if (
    cleaned.startsWith('//') ||
    (!cleaned.startsWith('/') && /^[a-z][a-z0-9+.-]*:/i.test(cleaned))
  ) {
    throw new Error(
      `Invalid markdown basePath "${cleaned}": expected a URL path prefix, not an absolute or protocol-relative URL`,
    )
  }
  const rawSegments = cleaned.replace(/^\/+|\/+$/g, '').split('/')
  const encodedSegments: string[] = []
  const decodedSegments: string[] = []
  for (const seg of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    } catch (error) {
      throw new Error(`Invalid markdown basePath "${cleaned}": malformed percent-encoding`, {
        cause: error,
      })
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      [...decoded].some((ch) => ch.charCodeAt(0) < 32)
    ) {
      throw new Error(
        `Invalid markdown basePath "${cleaned}": dot, empty, or traversal path segments are not allowed`,
      )
    }
    const preEscaped = decoded
      .replace(/%/g, '%25')
      .replace(/ /g, '%20')
      .replace(/\?/g, '%3F')
      .replace(/#/g, '%23')
    encodedSegments.push(new URL(`http://example.invalid/${preEscaped}`).pathname.slice(1))
    decodedSegments.push(decoded)
  }
  return {
    prefix: `/${encodedSegments.join('/')}`,
    segments: decodedSegments,
  }
}

/**
 * Prefixes a root-relative URL (`/about/`, `/images/a.png`, `/`) with the
 * normalized deployment `basePath` while leaving external URLs, protocol-relative
 * URLs, relative paths, fragments, queries, `mailto:`/`tel:` links, and paths
 * already carrying the `basePath` prefix untouched.
 *
 * @param href - The encoded URL from a Markdown link or image token.
 * @param base - Normalized base path configuration.
 * @returns The base-path-aware URL.
 */
function applyBasePath(href: string, base: NormalizedBasePath): string {
  if (!base.prefix) return href
  if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/\\')) return href
  const pathOnly = href.split(/[?#]/, 1)[0] ?? ''
  if (pathOnly === base.prefix || pathOnly.startsWith(`${base.prefix}/`)) return href
  const pathSegments = pathOnly.slice(1).split('/')
  if (pathSegments.length >= base.segments.length) {
    let allMatch = true
    for (let i = 0; i < base.segments.length; i++) {
      const decoded = decodePathSegmentStrict(pathSegments[i] ?? '')
      if (decoded === null || decoded !== base.segments[i]) {
        allMatch = false
        break
      }
    }
    if (allMatch) return href
  }
  return `${base.prefix}${href}`
}

// ---------------------------------------------------------------------------
// Heading text
// ---------------------------------------------------------------------------

/** Named HTML entities a rendered heading's text can carry, decoded for `toc`. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
}

/**
 * Decodes the HTML entities in a rendered heading's text, so the table of
 * contents carries what a reader sees (`A & B`, not `A &amp; B`).
 *
 * @param text - Tag-stripped heading text.
 * @returns The decoded text.
 */
function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]*));/g,
    (match, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (!decimal && !hex) return NAMED_ENTITIES[(name ?? '').toLowerCase()] ?? match
      const code = decimal ? Number(decimal) : parseInt(hex ?? '0', 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : match
    },
  )
}

/** Matches an image tag so its alt text survives when markup is stripped. */
const IMAGE_TAG = /<img\b[^>]*\balt="([^"]*)"[^>]*>/gi

/** Matches any HTML tag (used by `headingText` where all tags are inline). */
const TAG = /<[^>]+>/g

/**
 * Inline phrasing elements whose tags should be removed without inserting
 * whitespace so adjacent punctuation stays tight (for example,
 * `<code>foo()</code>,` becomes `foo(),`).
 */
const INLINE_HTML_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'i',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
  'wbr',
])

/** Matches an HTML tag, capturing its element name when present. */
const HTML_TAG = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)[^>]*>|<[^>]*>/g

/** Matches `<pre>...</pre>` block code regions so prose extraction can exclude them. */
const PRE_BLOCK = /<pre\b[^>]*>[\s\S]*?<\/pre>/gi

/**
 * Reduces a heading's rendered inline HTML to the text a reader sees: image
 * alt text in place of the image, every tag removed, entities decoded. This is
 * the heading text the `toc` carries and the heading id is built from.
 *
 * @param html - The heading's rendered inline HTML.
 * @returns The heading's visible text.
 */
function headingText(html: string): string {
  return decodeEntities(html.replace(IMAGE_TAG, '$1').replace(TAG, ''))
}

// ---------------------------------------------------------------------------
// elementAttributes & pieceAttributes
// ---------------------------------------------------------------------------

/** The `elementAttributes` option, keyed by the element it applies to. */
type ElementAttributes = NonNullable<MarkdownOptions['elementAttributes']>

/** Normalized, validated per-piece attributes keyed by lowercased HTML attribute name. */
type ValidatedPieceAttrs = Map<string, { name: string; value: string | true }>

/** Render-time per-piece attribute lookups keyed by AST token identity. */
interface PieceAnnotations {
  tokenAttrs: WeakMap<object, ValidatedPieceAttrs>
  tableRowAttrs: WeakMap<Tokens.Table, Map<number, ValidatedPieceAttrs>>
}

/** Attribute names refused on per-piece annotations to preserve renderer ownership and XSS safety. */
const REFUSED_PIECE_ATTRIBUTES = new Set([
  'href',
  'src',
  'srcdoc',
  'formaction',
  'xlink:href',
  'id',
])

/** Reports whether a per-piece attribute name is refused (`href`, `src`, `srcdoc`, `formaction`, `xlink:href`, `id`, or any `on*` event handler). */
function isRefusedPieceAttribute(name: string): boolean {
  const lower = name.toLowerCase()
  return REFUSED_PIECE_ATTRIBUTES.has(lower) || lower.startsWith('on')
}

/** Reports whether an attribute name is invalid in HTML (empty, whitespace, quotes, `<`, `>`, `/`, `=`, or control characters). */
function isInvalidPieceAttributeName(name: string): boolean {
  if (name.length === 0 || /[\s"'<>/=]/.test(name)) return true
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Appends whitespace-separated CSS class tokens into `target` without duplicating existing tokens. */
function appendUniqueClassTokens(target: string[], raw: string): void {
  for (const token of raw.trim().split(/\s+/)) {
    if (token && !target.includes(token)) target.push(token)
  }
}

/**
 * Validates and normalizes one per-piece attribute map, rejecting refused or
 * invalid HTML attribute names and non-primitive or non-finite values.
 *
 * @param attrs - Caller-supplied attribute map for a single piece.
 * @param pieceId - Piece identifier for error reporting.
 * @returns Normalized map ready for render-time emission, or `null` when empty.
 */
function validatePieceAttributeMap(
  attrs: MarkdownPieceAttributeMap,
  pieceId: string,
): ValidatedPieceAttrs | null {
  if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) {
    throw new I18nError(
      'markdown.pieceAttributes.invalidMap',
      { pieceId },
      'pieceAttributes for piece "{{pieceId}}" must be an object map of HTML attributes',
    )
  }
  const normalized: ValidatedPieceAttrs = new Map()
  const classTokens: string[] = []
  let hasClass = false

  for (const [name, value] of Object.entries(attrs)) {
    if (isRefusedPieceAttribute(name)) {
      throw new I18nError(
        'markdown.pieceAttributes.refused',
        { pieceId, name },
        'pieceAttributes cannot set "{{name}}" on piece "{{pieceId}}": the renderer refuses it',
      )
    }
    if (isInvalidPieceAttributeName(name)) {
      throw new I18nError(
        'markdown.pieceAttributes.invalidName',
        { pieceId, name },
        '"{{name}}" is not a valid attribute name (on piece "{{pieceId}}")',
      )
    }
    if (value === undefined || value === null || value === false) continue
    if (
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number')
    ) {
      throw new I18nError(
        'markdown.pieceAttributes.invalidValue',
        { pieceId, name },
        'pieceAttributes value for "{{name}}" on piece "{{pieceId}}" must be a string, boolean, or finite number',
      )
    }

    const lower = name.toLowerCase()
    if (lower === 'class') {
      if (typeof value === 'boolean') continue
      hasClass = true
      appendUniqueClassTokens(classTokens, String(value))
      continue
    }
    normalized.set(lower, { name, value: value === true ? true : String(value) })
  }

  if (hasClass && classTokens.length > 0) {
    normalized.set('class', { name: 'class', value: classTokens.join(' ') })
  }
  return normalized.size > 0 ? normalized : null
}

/** Type guard narrowing a `ReadonlyMap` implementation cleanly without assuming `Map` prototype identity. */
function isReadonlyPieceMap(
  value: unknown,
): value is ReadonlyMap<string, MarkdownPieceAttributeMap | null | undefined> {
  return (
    value instanceof Map ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as ReadonlyMap<unknown, unknown>).get === 'function' &&
      typeof (value as ReadonlyMap<unknown, unknown>).entries === 'function')
  )
}

/**
 * Validates static `pieceAttributes` entries (`Record` or `ReadonlyMap`) before rendering
 * so refused or invalid attribute names fail fast even when a key matches no piece.
 *
 * @param pieceAttributes - The `pieceAttributes` option, if any.
 */
function checkPieceAttributes(pieceAttributes: MarkdownPieceAttributes | undefined): void {
  if (!pieceAttributes || typeof pieceAttributes === 'function') return
  if (isReadonlyPieceMap(pieceAttributes)) {
    for (const [pieceId, attrs] of pieceAttributes.entries()) {
      if (attrs != null) validatePieceAttributeMap(attrs, String(pieceId))
    }
    return
  }
  if (typeof pieceAttributes !== 'object' || Array.isArray(pieceAttributes)) {
    throw new I18nError(
      'markdown.pieceAttributes.invalid',
      {},
      'pieceAttributes must be a record, Map, or resolver function',
    )
  }
  for (const [pieceId, attrs] of Object.entries(pieceAttributes)) {
    if (attrs != null) validatePieceAttributeMap(attrs, pieceId)
  }
}

/** The heading elements by level, for `elementAttributes`. */
const HEADING_ELEMENTS = [
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
] as const satisfies readonly MarkdownElement[]

/**
 * Resolves a heading level to the element `elementAttributes` names for it.
 *
 * @param depth - Heading level.
 * @returns The heading element, or `h6` for an out-of-range level.
 */
function headingElement(depth: number): (typeof HEADING_ELEMENTS)[number] {
  return HEADING_ELEMENTS[depth - 1] ?? 'h6'
}

/**
 * Renders the combined `elementAttributes` and optional per-piece attributes
 * for one element as HTML attribute text, merging `class` tokens cleanly,
 * deduplicating case-insensitively, and escaping every value exactly once.
 *
 * @param element - The element being rendered.
 * @param attributes - The `elementAttributes` option, if any.
 * @param omit - An attribute name handled separately (a class merged with the renderer's own), if any.
 * @param pieceAttrs - Validated per-piece attributes for this specific token, if any.
 * @returns A leading-space attribute string, or `''` when the element has none.
 */
function attributesFor(
  element: MarkdownElement,
  attributes: ElementAttributes | undefined,
  omit?: string,
  pieceAttrs?: ValidatedPieceAttrs,
): string {
  const values = attributes?.[element]
  if (!pieceAttrs || pieceAttrs.size === 0) {
    if (!values) return ''
    let rendered = ''
    for (const [name, value] of Object.entries(values)) {
      if (name === omit) continue
      rendered += ` ${name}="${escapeAttributeValue(value)}"`
    }
    return rendered
  }

  const omitLower = omit?.toLowerCase()
  const merged = new Map<string, { name: string; value: string | true }>()
  if (values) {
    for (const [name, value] of Object.entries(values)) {
      const lower = name.toLowerCase()
      if (lower === omitLower) continue
      merged.set(lower, { name, value })
    }
  }
  for (const [lower, entry] of pieceAttrs.entries()) {
    if (lower === omitLower) continue
    if (lower === 'class' && merged.has('class')) {
      const existing = merged.get('class')!
      const tokens: string[] = []
      if (typeof existing.value === 'string') appendUniqueClassTokens(tokens, existing.value)
      if (typeof entry.value === 'string') appendUniqueClassTokens(tokens, entry.value)
      if (tokens.length > 0) merged.set('class', { name: existing.name, value: tokens.join(' ') })
      continue
    }
    merged.set(lower, entry)
  }

  let rendered = ''
  for (const { name, value } of merged.values()) {
    rendered += value === true ? ` ${name}` : ` ${name}="${escapeAttributeValue(value)}"`
  }
  return rendered
}

/**
 * Adds attribute text to the opening tag an element's own rendering starts
 * with. Only that tag is touched: the element's content (a nested list, or raw
 * HTML that `sanitize: false` passes through) can hold the same tag name.
 *
 * @param html - The element's rendered HTML, starting with its opening `tag`.
 * @param tag - The element's tag name.
 * @param attributes - A leading-space attribute string, or `''`.
 * @returns The HTML with the attributes added when there are any.
 * @throws {Error} When `html` does not start with the opening `tag`.
 */
function withOpeningAttributes(html: string, tag: string, attributes: string): string {
  if (!attributes) return html
  const opening = new RegExp(`^<${tag}(?=[\\s>])`)
  if (!opening.test(html)) {
    throw new Error(`marked rendered a <${tag}> that does not start with its opening tag`)
  }
  return html.replace(opening, `<${tag}${attributes}`)
}

/** The default renderer, used for the structures this provider only adds attributes to. */
const defaultRenderer = new Renderer()

// ---------------------------------------------------------------------------
// Footnotes
// ---------------------------------------------------------------------------

/** A `footnoteRef` token: one `[^label]` reference, numbered by first reference. */
interface FootnoteRefToken {
  type: 'footnoteRef'
  raw: string
  /** The 0-based repeat index within the label's references. */
  index: number
  /** The label's order of first reference, as a string; the visible number. */
  id: string
  /** The raw label inside `[^…]`. */
  label: string
}

/** A `footnote` token: one definition and the references to it. */
interface FootnoteToken {
  type: 'footnote'
  raw: string
  label: string
  refs: FootnoteRefToken[]
  content: Token[]
}

/** The trailing `footnotes` block token holding every referenced definition, in first-reference order. */
interface FootnotesToken {
  type: 'footnotes'
  raw: string
  items: FootnoteToken[]
}

/**
 * Narrows an unknown value to a `footnoteRef` token.
 *
 * @param value - A token or arbitrary value.
 * @returns `true` when the value is a `footnoteRef` token.
 */
function isFootnoteRefToken(value: unknown): value is FootnoteRefToken {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'footnoteRef' &&
    'index' in value &&
    typeof value.index === 'number' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'label' in value &&
    typeof value.label === 'string'
  )
}

/**
 * Narrows an unknown value to a `footnote` token.
 *
 * @param value - A token or arbitrary value.
 * @returns `true` when the value is a `footnote` token.
 */
function isFootnoteToken(value: unknown): value is FootnoteToken {
  if (typeof value !== 'object' || value === null) return false
  if (!('label' in value) || typeof value.label !== 'string') return false
  if (!('refs' in value) || !Array.isArray(value.refs)) return false
  if (!value.refs.every(isFootnoteRefToken)) return false
  return 'content' in value && Array.isArray(value.content)
}

/**
 * Narrows an unknown value to the `footnotes` block token.
 *
 * @param value - A token or arbitrary value.
 * @returns `true` when the value is a `footnotes` token.
 */
function isFootnotesToken(value: unknown): value is FootnotesToken {
  if (typeof value !== 'object' || value === null) return false
  if (!('items' in value) || !Array.isArray(value.items)) return false
  return value.items.every(isFootnoteToken)
}

/**
 * The lowercased, attribute-escaped id for a footnote label, shared by the
 * reference and the list item so an anchor and its `fnref-` target match.
 *
 * @param label - The raw label inside `[^…]`.
 * @returns The label lowercased and escaped once for an attribute.
 */
function footnoteId(label: string): string {
  return escapeAttributeValue(label.toLowerCase())
}

/**
 * The `-n` suffix a repeat reference carries (`''` for the first reference).
 *
 * @param index - The 0-based repeat index.
 * @returns `-2`, `-3`, … for a repeat, or `''` for the first reference.
 */
function repeatSuffix(index: number): string {
  return index > 0 ? `-${index + 1}` : ''
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

interface ResolvedOptions {
  sanitize: boolean
  gfm: boolean
  breaks: boolean
  linkTarget: '_blank' | '_self' | undefined
  headingIds: boolean
  slugOverride: ((text: string) => string) | undefined
  elementAttributes: ElementAttributes | undefined
  basePath: NormalizedBasePath
}

/**
 * Merges per-call options over the provider config over the defaults.
 *
 * @param config - Provider configuration.
 * @param options - Per-call options, if any.
 * @returns The fully resolved options.
 */
function resolve(config: MarkedConfig, options: MarkedRenderOptions | undefined): ResolvedOptions {
  const rawBasePath = options?.basePath !== undefined ? options.basePath : config.basePath
  return {
    sanitize: options?.sanitize ?? config.sanitize ?? true,
    gfm: options?.gfm ?? config.gfm ?? true,
    breaks: options?.breaks ?? config.breaks ?? false,
    linkTarget: options?.linkTarget ?? config.linkTarget,
    headingIds: config.headingIds ?? true,
    slugOverride: config.slugify,
    elementAttributes: options?.elementAttributes,
    basePath: normalizeMarkdownBasePath(rawBasePath),
  }
}

/**
 * Optional render-time capture maps populated during a single `marked.parser()`
 * pass so nested pieces reuse the exact rendered HTML without re-running
 * stateful renderers (heading slugging, `toc`, or loose task-list checkboxes).
 */
interface RenderCapture {
  tokenHtml: WeakMap<object, string>
  tableRows: WeakMap<Tokens.Table, string[]>
}

/**
 * Pre-reserves every generated footnote DOM id (`fn-<label>` and
 * `fnref-<label>[repeat]`) into the shared document id namespace so headings
 * such as `## Fn 1` or `## Fnref 1` never collide with footnote anchors.
 *
 * @param tokens - Lexed top-level document tokens.
 * @param usedIds - Shared per-document id set.
 */
function reserveFootnoteIds(tokens: readonly Token[], usedIds: Set<string>): void {
  for (const token of tokens) {
    if (token.type !== 'footnotes' || !isFootnotesToken(token)) continue
    for (const item of token.items) {
      const raw = item.label.toLowerCase()
      usedIds.add(`fn-${raw}`)
      for (let index = 0; index < item.refs.length; index += 1) {
        usedIds.add(`fnref-${raw}${repeatSuffix(index)}`)
      }
    }
  }
}

/**
 * Default wrapper id reserved across the document id namespace so headings
 * such as `## Margin Notes` never collide with default margin-notes root wrappers.
 */
const RESERVED_WRAPPER_IDS = ['margin-notes'] as const

/**
 * Creates a fresh `Marked` instance with all Molecule sanitization, heading-id,
 * element-attribute, per-piece annotation, and GFM footnote extensions wired.
 *
 * @param opts - Resolved options.
 * @param capture - Optional capture maps populated during rendering.
 * @param annotations - Optional per-piece render-time attribute lookups.
 * @param usedIds - Shared per-document DOM id set reserving headings, footnotes, wrappers, and blocks.
 * @returns The `Marked` instance and its per-document `toc` accumulator.
 */
function createMarkedInstance(
  opts: ResolvedOptions,
  capture?: RenderCapture,
  annotations?: PieceAnnotations,
  usedIds: Set<string> = new Set(RESERVED_WRAPPER_IDS),
): { marked: Marked; toc: TocEntry[] } {
  const toc: TocEntry[] = []
  // One shared document id namespace: heading slugs are generated with core's rule
  // (or configured `slugify`) and disambiguated against footnotes, reserved wrapper ids,
  // and all previously emitted headings.
  const uniqueSlug = (text: string): string => {
    const base = createHeadingSlugger(opts.slugOverride)(text)
    return reserveUniqueId(base, usedIds)
  }
  const elementAttributes = opts.elementAttributes
  const linkAttrs = opts.linkTarget === '_blank' ? ' target="_blank" rel="noopener noreferrer"' : ''

  const marked = new Marked({
    gfm: opts.gfm,
    breaks: opts.breaks,
    async: false,
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag): string {
        const out = opts.sanitize ? escapeHtml(token.text) : token.text
        capture?.tokenHtml.set(token, out)
        return out
      },
      heading(this: Renderer, token: Tokens.Heading): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        const text = headingText(inner)
        const attributes = attributesFor(
          headingElement(token.depth),
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(token),
        )
        let out: string
        if (!opts.headingIds) {
          out = `<h${token.depth}${attributes}>${inner}</h${token.depth}>\n`
        } else {
          const id = uniqueSlug(text)
          toc.push({ id, text, level: token.depth })
          out = `<h${token.depth} id="${escapeAttributeValue(id)}"${attributes}>${inner}</h${token.depth}>\n`
        }
        capture?.tokenHtml.set(token, out)
        return out
      },
      paragraph(this: Renderer, token: Tokens.Paragraph): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        const attributes = attributesFor(
          'p',
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(token),
        )
        const out = `<p${attributes}>${inner}</p>\n`
        capture?.tokenHtml.set(token, out)
        return out
      },
      blockquote(this: Renderer, token: Tokens.Blockquote): string {
        const body = this.parser.parse(token.tokens ?? [])
        const attributes = attributesFor(
          'blockquote',
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(token),
        )
        const out = `<blockquote${attributes}>\n${body}</blockquote>\n`
        capture?.tokenHtml.set(token, out)
        return out
      },
      hr(token: Tokens.Hr): string {
        const attributes = attributesFor(
          'hr',
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(token),
        )
        const out = `<hr${attributes}>\n`
        capture?.tokenHtml.set(token, out)
        return out
      },
      strong(this: Renderer, token: Tokens.Strong): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        return `<strong${attributesFor('strong', elementAttributes)}>${inner}</strong>`
      },
      em(this: Renderer, token: Tokens.Em): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        return `<em${attributesFor('em', elementAttributes)}>${inner}</em>`
      },
      del(this: Renderer, token: Tokens.Del): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        return `<del${attributesFor('del', elementAttributes)}>${inner}</del>`
      },
      codespan(token: Tokens.Codespan): string {
        return `<code${attributesFor('code', elementAttributes)}>${token.text}</code>`
      },
      link(this: Renderer, token: Tokens.Link): string {
        const inner = this.parser.parseInline(token.tokens ?? [])
        const encoded = encodeUrl(token.href)
        if (isRefusedMarkdownUrl(encoded, opts.sanitize)) return inner
        const href = applyBasePath(encoded, opts.basePath)
        // `token.title` is already HTML-escaped by the marked lexer; escaping it
        // again would show `&amp;quot;` to the reader.
        const title = token.title ? ` title="${token.title}"` : ''
        const attributes = attributesFor('a', elementAttributes)
        return `<a href="${escapeAttributeValue(href)}"${title}${linkAttrs}${attributes}>${inner}</a>`
      },
      image(token: Tokens.Image): string {
        const encoded = encodeUrl(token.href)
        // `token.text` is the already-escaped alt text.
        if (isRefusedMarkdownUrl(encoded, opts.sanitize)) return token.text
        const href = applyBasePath(encoded, opts.basePath)
        const title = token.title ? ` title="${token.title}"` : ''
        const attributes = attributesFor('img', elementAttributes)
        return `<img src="${escapeAttributeValue(href)}" alt="${token.text}"${title}${attributes}>`
      },
      code(token: Tokens.Code): string {
        const lang = (token.lang ?? '').trim().split(/\s+/)[0]
        // A fenced block already carries its language class; a configured `class`
        // is merged into it so neither replaces the other.
        const userClass = elementAttributes?.code?.class
        const classes = [lang ? `language-${lang}` : '', userClass ?? ''].filter(Boolean).join(' ')
        const cls = classes ? ` class="${escapeAttributeValue(classes)}"` : ''
        const body = token.escaped ? token.text : escapeHtml(token.text)
        const preAttributes = attributesFor(
          'pre',
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(token),
        )
        const codeAttributes = attributesFor('code', elementAttributes, 'class')
        const out = `<pre${preAttributes}><code${cls}${codeAttributes}>${body}\n</code></pre>\n`
        capture?.tokenHtml.set(token, out)
        return out
      },
      list(this: Renderer, token: Tokens.List): string {
        const tag = token.ordered ? 'ol' : 'ul'
        return withOpeningAttributes(
          defaultRenderer.list.call(this, token),
          tag,
          attributesFor(tag, elementAttributes),
        )
      },
      listitem(this: Renderer, item: Tokens.ListItem): string {
        // Non-mutating clone of marked's listitem rendering so loose task-list
        // tokens stay pure across annotated render passes.
        let itemBody = ''
        let childTokens = item.tokens
        if (item.task) {
          const checkbox = this.checkbox({ checked: Boolean(item.checked) })
          if (item.loose) {
            if (item.tokens.length > 0 && item.tokens[0]?.type === 'paragraph') {
              const firstPara = item.tokens[0] as Tokens.Paragraph
              const innerTokens = firstPara.tokens
              const clonedInnerTokens =
                innerTokens && innerTokens.length > 0 && innerTokens[0]?.type === 'text'
                  ? [
                      {
                        ...innerTokens[0],
                        text: `${checkbox} ${(innerTokens[0] as Tokens.Text).text}`,
                      },
                      ...innerTokens.slice(1),
                    ]
                  : innerTokens
              childTokens = [
                {
                  ...firstPara,
                  text: `${checkbox} ${firstPara.text}`,
                  ...(clonedInnerTokens !== undefined ? { tokens: clonedInnerTokens } : {}),
                },
                ...item.tokens.slice(1),
              ]
            } else {
              childTokens = [
                {
                  type: 'text',
                  raw: `${checkbox} `,
                  text: `${checkbox} `,
                },
                ...item.tokens,
              ]
            }
          } else {
            itemBody += `${checkbox} `
          }
        }
        itemBody += this.parser.parse(childTokens, Boolean(item.loose))
        const attributes = attributesFor(
          'li',
          elementAttributes,
          undefined,
          annotations?.tokenAttrs.get(item),
        )
        const out = `<li${attributes}>${itemBody}</li>\n`
        capture?.tokenHtml.set(item, out)
        return out
      },
      checkbox(token: Tokens.Checkbox): string {
        const checked = token.checked ? 'checked="" ' : ''
        return `<input ${checked}disabled="" type="checkbox"${attributesFor('input', elementAttributes)}>`
      },
      table(this: Renderer, token: Tokens.Table): string {
        // marked's own table markup, written here so each of its parts gets its attributes where
        // it is made (a cell's raw HTML can hold a `<tbody>` too).
        const rowAnnotations = annotations?.tableRowAttrs.get(token)
        const headerAttrs = attributesFor(
          'tr',
          elementAttributes,
          undefined,
          rowAnnotations?.get(0),
        )
        const header = `<tr${headerAttrs}>\n${token.header.map((cell) => this.tablecell(cell)).join('')}</tr>\n`
        const bodyRows = token.rows.map((row, rowIndex) => {
          const rowAttrs = attributesFor(
            'tr',
            elementAttributes,
            undefined,
            rowAnnotations?.get(rowIndex + 1),
          )
          return `<tr${rowAttrs}>\n${row.map((cell) => this.tablecell(cell)).join('')}</tr>\n`
        })
        capture?.tableRows.set(token, [header, ...bodyRows])
        const rows = bodyRows.join('')
        const body = rows
          ? `<tbody${attributesFor('tbody', elementAttributes)}>${rows}</tbody>`
          : ''
        return (
          `<table${attributesFor('table', elementAttributes)}>\n` +
          `<thead${attributesFor('thead', elementAttributes)}>\n${header}</thead>\n${body}</table>\n`
        )
      },
      tablerow(this: Renderer, token: Tokens.TableRow): string {
        return withOpeningAttributes(
          defaultRenderer.tablerow.call(this, token),
          'tr',
          attributesFor('tr', elementAttributes),
        )
      },
      tablecell(this: Renderer, token: Tokens.TableCell): string {
        const tag = token.header ? 'th' : 'td'
        return withOpeningAttributes(
          defaultRenderer.tablecell.call(this, token),
          tag,
          attributesFor(tag, elementAttributes),
        )
      },
    },
  })

  // Footnotes: `marked-footnote` tokenizes `[^label]` references and `[^label]:`
  // definitions; this provider renders both token kinds itself so the DOM
  // matches the shared contract (`fn-`/`fnref-` ids, no `<h2>`, no classes) and
  // its two user-visible labels come from `t()`. A fresh extension instance per
  // render restarts numbering, so two renders of one document are identical.
  const renderFootnoteRef = (token: Tokens.Generic): string => {
    if (!isFootnoteRefToken(token)) return ''
    const id = footnoteId(token.label)
    const repeat = repeatSuffix(token.index)
    return (
      `<sup><a href="#fn-${id}" id="fnref-${id}${repeat}" data-footnote-ref` +
      `${attributesFor('a', elementAttributes)}>${token.id}</a></sup>`
    )
  }

  const renderFootnotes = function (this: RendererThis, token: Tokens.Generic): string {
    if (!isFootnotesToken(token) || token.items.length === 0) return ''
    let items = ''
    for (const item of token.items) {
      const id = footnoteId(item.label)
      const content = this.parser.parse(item.content).trimEnd()
      const wrappedInParagraph = content.endsWith('</p>')
      items += `<li id="fn-${id}"${attributesFor('li', elementAttributes)}>\n`
      items += wrappedInParagraph ? content.replace(/<\/p>$/, '') : content
      item.refs.forEach((ref, index) => {
        const reference = `${ref.id}${repeatSuffix(index)}`
        const label = t(
          'markdown.footnotes.backToReference',
          { reference },
          { defaultValue: 'Back to reference {{reference}}' },
        )
        const marker = index > 0 ? `↩<sup>${index + 1}</sup>` : '↩'
        items +=
          ` <a href="#fnref-${id}${repeatSuffix(index)}" data-footnote-backref` +
          `${attributesFor('a', elementAttributes)} aria-label="${escapeAttributeValue(label)}">${marker}</a>`
      })
      items += wrappedInParagraph ? '</p>\n' : '\n'
      items += '</li>\n'
    }
    const sectionLabel = t('markdown.footnotes.label', undefined, { defaultValue: 'Footnotes' })
    const pieceAttrs = annotations?.tokenAttrs.get(token)
    const filteredPieceAttrs = pieceAttrs
      ? new Map(
          [...pieceAttrs.entries()].filter(
            ([lower]) => lower !== 'data-footnotes' && lower !== 'aria-label',
          ),
        )
      : undefined
    const effectiveAriaLabel = pieceAttrs?.get('aria-label')
    const ariaLabelValue =
      typeof effectiveAriaLabel?.value === 'string' ? effectiveAriaLabel.value : sectionLabel
    const out =
      `<section data-footnotes aria-label="${escapeAttributeValue(ariaLabelValue)}"` +
      `${attributesFor('footnotes', elementAttributes, 'aria-label', filteredPieceAttrs)}>\n` +
      `<ol${attributesFor('ol', elementAttributes)}>\n${items}</ol>\n</section>\n`
    capture?.tokenHtml.set(token, out)
    return out
  }

  const footnoteRenderers: MarkedExtension = {
    extensions: [
      { name: 'footnoteRef', renderer: renderFootnoteRef },
      { name: 'footnotes', renderer: renderFootnotes },
    ],
  }
  marked.use(markedFootnote())
  marked.use({
    hooks: {
      processAllTokens(tokens) {
        reserveFootnoteIds(tokens, usedIds)
        return tokens
      },
    },
  })
  marked.use(footnoteRenderers)

  return { marked, toc }
}

/**
 * Renders one markdown document with a fresh `Marked` instance, so per-call
 * options and the per-document table of contents never leak between calls.
 *
 * @param markdown - The markdown source.
 * @param opts - Resolved options.
 * @returns The HTML and the table of contents.
 */
function renderDocument(markdown: string, opts: ResolvedOptions): RenderedMarkdown {
  const usedIds = new Set<string>(RESERVED_WRAPPER_IDS)
  const { marked, toc } = createMarkedInstance(opts, undefined, undefined, usedIds)
  const html = marked.parse(markdown) as string
  return { html, toc }
}

const KNOWN_BLOCK_KINDS = new Set<MarkdownBlockKind>([
  'heading',
  'paragraph',
  'code',
  'blockquote',
  'list',
  'table',
  'hr',
  'html',
  'footnotes',
])

/**
 * Converts rendered block HTML to readable plain text, preserving image alt
 * text, stripping inline tags without adding spurious spaces around adjacent
 * punctuation, separating block and line-break elements with a space, and
 * decoding HTML entities.
 *
 * @param html - Rendered HTML fragment.
 * @returns Plain readable text.
 */
function plainTextFromHtml(html: string): string {
  const withAlt = html.replace(IMAGE_TAG, '$1')
  const stripped = withAlt.replace(HTML_TAG, (_match, tagName: string | undefined) =>
    tagName && INLINE_HTML_TAGS.has(tagName.toLowerCase()) ? '' : ' ',
  )
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim()
}

/**
 * Extracts readable prose from rendered HTML with `<pre>...</pre>` block code
 * excluded while keeping inline `<code>` spans part of prose.
 *
 * @param html - Rendered HTML fragment.
 * @returns Readable prose text.
 */
function proseTextFromHtml(html: string): string {
  return plainTextFromHtml(html.replace(PRE_BLOCK, ' '))
}

/**
 * Maps a top-level leaf block kind to its corresponding piece kind.
 *
 * @param kind - Top-level block kind.
 * @returns Matching piece kind.
 */
function leafPieceKind(kind: MarkdownBlockKind): MarkdownBlockPieceKind {
  if (kind === 'heading' || kind === 'paragraph' || kind === 'code') return kind
  return 'other'
}

type PieceTarget =
  | { kind: 'token'; token: Token }
  | { kind: 'table-row'; tableToken: Tokens.Table; rowIndex: number }

type RawBlockPiece = Omit<MarkdownBlockPiece, 'id'> & { target: PieceTarget }

/**
 * Walks nested tokens inside a container block (`blockquote`, `list`, `table`)
 * and appends annotatable pieces using HTML already captured during the single
 * document render pass.
 *
 * @param tokens - Child tokens to walk.
 * @param inBlockquote - Whether these tokens sit inside a blockquote.
 * @param capture - Render-time HTML capture maps.
 * @param marked - Configured `Marked` instance for fallback extension tokens.
 * @param links - Shared reference link definitions from the document lex pass.
 * @param out - Accumulator for collected pieces.
 */
function collectNestedPieces(
  tokens: Token[],
  inBlockquote: boolean,
  capture: RenderCapture,
  marked: Marked,
  links: TokensList['links'],
  out: RawBlockPiece[],
): void {
  for (const child of tokens) {
    if (child.type === 'space' || child.type === 'def') continue
    if (child.type === 'blockquote') {
      collectNestedPieces(
        (child as Tokens.Blockquote).tokens ?? [],
        true,
        capture,
        marked,
        links,
        out,
      )
      continue
    }
    if (child.type === 'list') {
      for (const item of (child as Tokens.List).items) {
        const itemHtml = capture.tokenHtml.get(item) ?? ''
        if (!itemHtml.trim()) continue
        out.push({
          kind: 'list-item',
          html: itemHtml,
          text: plainTextFromHtml(itemHtml),
          proseText: proseTextFromHtml(itemHtml),
          target: { kind: 'token', token: item },
        })
      }
      continue
    }
    if (child.type === 'table') {
      const tableToken = child as Tokens.Table
      const tableRows = capture.tableRows.get(tableToken) ?? []
      for (let rowIndex = 0; rowIndex < tableRows.length; rowIndex++) {
        const rowHtml = tableRows[rowIndex] ?? ''
        if (!rowHtml.trim()) continue
        out.push({
          kind: 'table-row',
          html: rowHtml,
          text: plainTextFromHtml(rowHtml),
          proseText: proseTextFromHtml(rowHtml),
          target: { kind: 'table-row', tableToken, rowIndex },
        })
      }
      continue
    }
    if (child.type === 'paragraph') {
      const childHtml = capture.tokenHtml.get(child) ?? ''
      if (!childHtml.trim()) continue
      out.push({
        kind: inBlockquote ? 'blockquote-paragraph' : 'paragraph',
        html: childHtml,
        text: plainTextFromHtml(childHtml),
        proseText: proseTextFromHtml(childHtml),
        target: { kind: 'token', token: child },
      })
      continue
    }
    if (child.type === 'heading') {
      const childHtml = capture.tokenHtml.get(child) ?? ''
      if (!childHtml.trim()) continue
      out.push({
        kind: 'heading',
        html: childHtml,
        text: plainTextFromHtml(childHtml),
        proseText: proseTextFromHtml(childHtml),
        target: { kind: 'token', token: child },
      })
      continue
    }
    if (child.type === 'code') {
      const childHtml = capture.tokenHtml.get(child) ?? ''
      if (!childHtml.trim()) continue
      out.push({
        kind: 'code',
        html: childHtml,
        text: plainTextFromHtml(childHtml),
        proseText: '',
        target: { kind: 'token', token: child },
      })
      continue
    }
    const childHtml =
      capture.tokenHtml.get(child) ?? marked.parser(Object.assign([child], { links }))
    if (!childHtml.trim()) continue
    out.push({
      kind: 'other',
      html: childHtml,
      text: plainTextFromHtml(childHtml),
      proseText: proseTextFromHtml(childHtml),
      target: { kind: 'token', token: child },
    })
  }
}

/**
 * Reserves `preferred` when unused, otherwise appends a numeric suffix until unique.
 *
 * @param preferred - Candidate identifier.
 * @param usedIds - Already claimed identifiers across blocks and pieces.
 * @returns A unique identifier registered in `usedIds`.
 */
function reserveUniqueId(preferred: string, usedIds: Set<string>): string {
  if (!usedIds.has(preferred)) {
    usedIds.add(preferred)
    return preferred
  }
  let suffix = 2
  while (usedIds.has(`${preferred}-${suffix}`)) {
    suffix++
  }
  const unique = `${preferred}-${suffix}`
  usedIds.add(unique)
  return unique
}

/**
 * Reserves the first unused `block-<index>` identifier starting at `startIndex`.
 *
 * @param startIndex - Initial block index.
 * @param usedIds - Already claimed identifiers across headings, blocks, and pieces.
 * @returns A unique `block-<n>` identifier registered in `usedIds`.
 */
function reserveGeneratedBlockId(startIndex: number, usedIds: Set<string>): string {
  let index = startIndex
  while (usedIds.has(`block-${index}`)) {
    index++
  }
  const id = `block-${index}`
  usedIds.add(id)
  return id
}

/**
 * Extracts annotatable pieces and their AST token targets for one top-level
 * block from `marked`'s token tree.
 *
 * @param token - Top-level token.
 * @param id - Block identifier.
 * @param kind - Top-level block kind.
 * @param html - Rendered block HTML.
 * @param text - Block plain text.
 * @param proseText - Block prose text.
 * @param capture - Render-time HTML capture maps.
 * @param marked - Configured `Marked` instance.
 * @param links - Shared reference link definitions.
 * @param usedIds - Already claimed identifiers across headings, blocks, and pieces.
 * @returns Ordered list of pieces and matching AST targets for the block.
 */
function extractBlockPieces(
  token: Token,
  id: string,
  kind: MarkdownBlockKind,
  html: string,
  text: string,
  proseText: string,
  capture: RenderCapture,
  marked: Marked,
  links: TokensList['links'],
  usedIds: Set<string>,
): { pieces: MarkdownBlockPiece[]; targets: PieceTarget[] } {
  if (kind === 'blockquote' || kind === 'list' || kind === 'table') {
    const rawPieces: RawBlockPiece[] = []
    if (kind === 'blockquote') {
      collectNestedPieces(
        (token as Tokens.Blockquote).tokens ?? [],
        true,
        capture,
        marked,
        links,
        rawPieces,
      )
    } else if (kind === 'list') {
      for (const item of (token as Tokens.List).items) {
        const itemHtml = capture.tokenHtml.get(item) ?? ''
        if (!itemHtml.trim()) continue
        rawPieces.push({
          kind: 'list-item',
          html: itemHtml,
          text: plainTextFromHtml(itemHtml),
          proseText: proseTextFromHtml(itemHtml),
          target: { kind: 'token', token: item },
        })
      }
    } else {
      const tableToken = token as Tokens.Table
      const tableRows = capture.tableRows.get(tableToken) ?? []
      for (let rowIndex = 0; rowIndex < tableRows.length; rowIndex++) {
        const rowHtml = tableRows[rowIndex] ?? ''
        if (!rowHtml.trim()) continue
        rawPieces.push({
          kind: 'table-row',
          html: rowHtml,
          text: plainTextFromHtml(rowHtml),
          proseText: proseTextFromHtml(rowHtml),
          target: { kind: 'table-row', tableToken, rowIndex },
        })
      }
    }
    if (rawPieces.length > 0) {
      const pieces: MarkdownBlockPiece[] = []
      const targets: PieceTarget[] = []
      for (let index = 0; index < rawPieces.length; index++) {
        const { target, ...pieceBody } = rawPieces[index]!
        pieces.push({
          id: reserveUniqueId(`${id}-p${index}`, usedIds),
          ...pieceBody,
        })
        targets.push(target)
      }
      return { pieces, targets }
    }
    return {
      pieces: [{ id, kind: 'other', html, text, proseText }],
      targets: [{ kind: 'token', token }],
    }
  }

  return {
    pieces: [
      {
        id,
        kind: leafPieceKind(kind),
        html,
        text,
        proseText,
      },
    ],
    targets: [{ kind: 'token', token }],
  }
}

/**
 * Resolves the raw per-piece attribute map from a static record, `Map`, or callback.
 *
 * @param source - Caller-supplied `pieceAttributes` option.
 * @param piece - Target piece metadata.
 * @param block - Owning block metadata.
 * @returns Raw attribute map for the piece, or `undefined` when unannotated.
 */
function lookupPieceAttributes(
  source: MarkdownPieceAttributes,
  piece: MarkdownBlockPiece,
  block: MarkdownBlock,
): MarkdownPieceAttributeMap | null | undefined {
  if (typeof source === 'function') return source(piece, block)
  if (isReadonlyPieceMap(source)) return source.get(piece.id)
  return Object.hasOwn(source, piece.id) ? source[piece.id] : undefined
}

/**
 * Parses a Markdown document ONCE into canonical top-level blocks with
 * sanitized HTML, plain text, code-free `proseText`, nested `pieces`, heading
 * ids, and full document `html` + `toc`.
 *
 * Pass `options.pieceAttributes` (a `Record<pieceId, attrs>`, `ReadonlyMap`,
 * or `(piece, block) => attrs` resolver) to attach validated, escaped HTML
 * attributes directly to rendered piece opening tags at render time without
 * post-hoc HTML string replacement.
 *
 * Reference link definitions (`[id]: url`) and footnote definitions stay
 * resolved across every block because `tokens.links` is preserved during
 * per-block rendering. Use this instead of blank-line string splitting so
 * articles, feeds, provenance attribution, and section summaries always agree
 * on block boundaries (including irregular fences, indented code, nested lists,
 * reference links, and footnotes).
 *
 * @param markdown - The markdown source string.
 * @param options - Optional rendering configuration (defaults to `sanitize: true`, `gfm: true`).
 * @param config - Optional provider configuration (`headingIds`, `slugify`, defaults).
 * @returns Canonical top-level blocks, full concatenated `html`, and `toc`.
 */
export function parseMarkdownBlocks(
  markdown: string,
  options?: MarkedRenderOptions,
  config: MarkedConfig = {},
): ParsedMarkdownBlocks {
  checkElementAttributes(options?.elementAttributes)
  checkPieceAttributes(options?.pieceAttributes)
  if (options?.components !== undefined) {
    throw new I18nError(
      'markdown.components.unsupported',
      {},
      'The marked provider cannot use components, because it returns an HTML string. Use elementAttributes to add attributes.',
    )
  }
  const opts = resolve(config, options)
  const capture: RenderCapture = {
    tokenHtml: new WeakMap(),
    tableRows: new WeakMap(),
  }
  const usedIds = new Set<string>(RESERVED_WRAPPER_IDS)
  const { marked, toc } = createMarkedInstance(opts, capture, undefined, usedIds)
  const tokens = marked.lexer(String(markdown ?? ''))
  if (marked.defaults.walkTokens) {
    marked.walkTokens(tokens, marked.defaults.walkTokens)
  }
  reserveFootnoteIds(tokens, usedIds)
  // `marked-footnote` attaches the `footnotes` block token at index 0 during
  // lexing and relies on `marked.parse`'s renderer/walk pass to emit it at the
  // end of the document; preserve document order (content first, footnotes last)
  // so concatenated block HTML matches `provider.render()` byte-for-byte.
  const orderedTokens = [
    ...tokens.filter((token) => token.type !== 'footnotes'),
    ...tokens.filter((token) => token.type === 'footnotes'),
  ]
  const blocks: MarkdownBlock[] = []
  const blockPieceTargets: PieceTarget[][] = []
  const renderedBlocks: Array<{
    token: Token
    kind: MarkdownBlockKind
    depth?: number
    headingId?: string
    html: string
    text: string
    proseText: string
  }> = []

  for (const token of orderedTokens) {
    if (token.type === 'space' || token.type === 'def') continue
    const single: TokensList = Object.assign([token], { links: tokens.links })
    const tocBefore = toc.length
    const html = marked.parser(single)
    if (!html.trim()) continue
    const kind: MarkdownBlockKind = KNOWN_BLOCK_KINDS.has(token.type as MarkdownBlockKind)
      ? (token.type as MarkdownBlockKind)
      : 'other'
    const depth =
      token.type === 'heading' && typeof (token as Tokens.Heading).depth === 'number'
        ? (token as Tokens.Heading).depth
        : undefined
    const headingId =
      kind === 'heading' && toc.length > tocBefore ? toc[toc.length - 1]?.id : undefined
    const text = plainTextFromHtml(html)
    const proseText = kind === 'code' ? '' : proseTextFromHtml(html)
    renderedBlocks.push({
      token,
      kind,
      ...(depth !== undefined ? { depth } : {}),
      ...(headingId !== undefined ? { headingId } : {}),
      html,
      text,
      proseText,
    })
  }

  // All reserved wrapper ids, footnote ids (`fn-*`, `fnref-*`), and heading `#id`
  // values are already claimed in `usedIds`, so every generated `block-<n>` and
  // `block-<n>-p<k>` id is strictly disjoint across the whole document namespace.
  const assignedIds = renderedBlocks.map((_entry, index) => reserveGeneratedBlockId(index, usedIds))

  for (let index = 0; index < renderedBlocks.length; index++) {
    const entry = renderedBlocks[index]!
    const id = assignedIds[index]!
    const { pieces, targets } = extractBlockPieces(
      entry.token,
      id,
      entry.kind,
      entry.html,
      entry.text,
      entry.proseText,
      capture,
      marked,
      tokens.links,
      usedIds,
    )
    blockPieceTargets.push(targets)
    blocks.push({
      id,
      ...(entry.headingId !== undefined ? { headingId: entry.headingId } : {}),
      kind: entry.kind,
      ...(entry.depth !== undefined ? { depth: entry.depth } : {}),
      markdown: String(entry.token.raw ?? '').trim(),
      html: entry.html,
      text: entry.text,
      proseText: entry.proseText,
      pieces,
    })
  }

  const pieceAttributes = options?.pieceAttributes
  if (pieceAttributes !== undefined) {
    const annotations: PieceAnnotations = {
      tokenAttrs: new WeakMap(),
      tableRowAttrs: new WeakMap(),
    }
    let hasAnnotations = false
    for (let blockIdx = 0; blockIdx < blocks.length; blockIdx++) {
      const block = blocks[blockIdx]!
      const targets = blockPieceTargets[blockIdx]!
      for (let pieceIdx = 0; pieceIdx < block.pieces.length; pieceIdx++) {
        const piece = block.pieces[pieceIdx]!
        const target = targets[pieceIdx]!
        const raw = lookupPieceAttributes(pieceAttributes, piece, block)
        if (raw == null) continue
        const validated = validatePieceAttributeMap(raw, piece.id)
        if (!validated) continue
        hasAnnotations = true
        if (target.kind === 'token') {
          annotations.tokenAttrs.set(target.token, validated)
        } else {
          let rowMap = annotations.tableRowAttrs.get(target.tableToken)
          if (!rowMap) {
            rowMap = new Map()
            annotations.tableRowAttrs.set(target.tableToken, rowMap)
          }
          rowMap.set(target.rowIndex, validated)
        }
      }
    }

    if (hasAnnotations) {
      const annotatedCapture: RenderCapture = {
        tokenHtml: new WeakMap(),
        tableRows: new WeakMap(),
      }
      const annotatedUsedIds = new Set<string>(RESERVED_WRAPPER_IDS)
      reserveFootnoteIds(tokens, annotatedUsedIds)
      const { marked: annotatedMarked } = createMarkedInstance(
        opts,
        annotatedCapture,
        annotations,
        annotatedUsedIds,
      )
      for (let blockIdx = 0; blockIdx < renderedBlocks.length; blockIdx++) {
        const entry = renderedBlocks[blockIdx]!
        const block = blocks[blockIdx]!
        const targets = blockPieceTargets[blockIdx]!
        const single: TokensList = Object.assign([entry.token], { links: tokens.links })
        const annotatedHtml = annotatedMarked.parser(single)
        block.html = annotatedHtml
        for (let pieceIdx = 0; pieceIdx < block.pieces.length; pieceIdx++) {
          const piece = block.pieces[pieceIdx]!
          const target = targets[pieceIdx]!
          if (
            block.pieces.length === 1 &&
            target.kind === 'token' &&
            target.token === entry.token
          ) {
            piece.html = annotatedHtml
          } else if (target.kind === 'token') {
            piece.html = annotatedCapture.tokenHtml.get(target.token) ?? piece.html
          } else {
            piece.html =
              annotatedCapture.tableRows.get(target.tableToken)?.[target.rowIndex] ?? piece.html
          }
        }
      }
    }
  }

  return {
    blocks,
    html: blocks.map((b) => b.html).join(''),
    toc,
  }
}

/**
 * Creates a markdown provider backed by `marked`.
 *
 * @param config - Provider defaults; per-call {@link MarkedRenderOptions} override the shared ones.
 * @returns A {@link MarkedProvider} compatible with `@molecule/app-markdown`'s `MarkdownProvider`.
 */
export function createProvider(config: MarkedConfig = {}): MarkedProvider {
  normalizeMarkdownBasePath(config.basePath)
  return {
    name: 'marked',
    render(markdown: string, options?: MarkedRenderOptions): RenderedMarkdown {
      checkElementAttributes(options?.elementAttributes)
      checkPieceAttributes(options?.pieceAttributes)
      if (options?.components !== undefined) {
        throw new I18nError(
          'markdown.components.unsupported',
          {},
          'The marked provider cannot use components, because it returns an HTML string. Use elementAttributes to add attributes.',
        )
      }
      if (options?.pieceAttributes !== undefined) {
        const { html, toc } = parseMarkdownBlocks(markdown, options, config)
        return { html, toc }
      }
      return renderDocument(String(markdown ?? ''), resolve(config, options))
    },
  }
}

/** The default provider: sanitize on, GFM on, no `target`, heading ids on, root `basePath`. */
export const provider: MarkedProvider = createProvider()
