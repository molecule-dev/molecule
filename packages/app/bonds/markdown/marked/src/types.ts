/**
 * Configuration for the marked markdown provider.
 *
 * @module
 */

import type { MarkdownOptions, MarkdownProvider, RenderedMarkdown } from '@molecule/app-markdown'

/**
 * Provider-specific configuration for {@link createProvider}. These are the
 * defaults baked into a provider instance; per-call {@link MarkedRenderOptions}
 * override the ones they share (`sanitize`, `gfm`, `breaks`, `linkTarget`,
 * `basePath`).
 */
export interface MarkedConfig {
  /**
   * Whether to sanitize by default (the XSS gate). When `true` (default) raw
   * HTML in the source is escaped to inert text and a link or image URL
   * `isSafeMarkdownUrl` refuses renders as its text instead of an element.
   * When `false`, raw HTML passes through untouched and any scheme is kept
   * **except** `javascript:` and `vbscript:`, which are never emitted (only
   * for fully trusted, app-authored content). Defaults to `true`.
   */
  sanitize?: boolean
  /**
   * Whether to enable GitHub Flavored Markdown (tables, strikethrough, task
   * lists, autolinks) by default. Defaults to `true`.
   */
  gfm?: boolean
  /**
   * Whether a single newline inside a paragraph becomes a `<br>` by default.
   * Defaults to `false`.
   */
  breaks?: boolean
  /**
   * Default `target` for rendered links. `_blank` also adds
   * `rel="noopener noreferrer"`; `_self` and leaving it unset emit no
   * `target` attribute. Defaults to unset.
   */
  linkTarget?: '_blank' | '_self'
  /**
   * Whether headings get a slug `id` (so `result.toc` anchors resolve).
   * Defaults to `true`.
   */
  headingIds?: boolean
  /**
   * Custom slug function for heading ids. Defaults to a lowercase, hyphenated
   * slug of the heading's text; duplicate slugs in one document get a `-2`,
   * `-3`, ... suffix regardless of the function used.
   */
  slugify?: (text: string) => string
  /**
   * Optional deployment base path (for example `'/docs/'` or `'/team/blog/'`)
   * prefixed onto root-relative Markdown links and images (`/about/` becomes
   * `/docs/about/`). External URLs, protocol-relative URLs, relative paths,
   * fragments, `mailto:`/`tel:` links, and paths already prefixed with
   * `basePath` are left unchanged. Defaults to `'/'` (no prefix).
   */
  basePath?: string
}

/**
 * Kind of a top-level Markdown block returned by {@link parseMarkdownBlocks}.
 */
export type MarkdownBlockKind =
  | 'heading'
  | 'paragraph'
  | 'code'
  | 'blockquote'
  | 'list'
  | 'table'
  | 'hr'
  | 'html'
  | 'footnotes'
  | 'other'

/**
 * Kind of a nested annotatable piece inside a {@link MarkdownBlock}.
 */
export type MarkdownBlockPieceKind =
  'heading' | 'paragraph' | 'blockquote-paragraph' | 'list-item' | 'table-row' | 'code' | 'other'

/**
 * One nested annotatable unit inside a {@link MarkdownBlock}, derived directly
 * from `marked`'s token tree without post-hoc HTML parsing.
 */
export interface MarkdownBlockPiece {
  /** Stable deterministic piece identifier (the block id for leaf blocks, or `<block.id>-p<index>` for nested children). */
  id: string
  /** Piece kind. */
  kind: MarkdownBlockPieceKind
  /** Rendered (and sanitized when `sanitize !== false`) HTML of this piece. */
  html: string
  /** Plain readable text extracted from the rendered HTML (decoded entities). */
  text: string
  /** Readable prose text with `<pre>...</pre>` block code excluded (inline `<code>` spans stay part of prose). */
  proseText: string
}

/**
 * One top-level block from a single Markdown parse, with both its sanitized
 * HTML and its plain readable text so articles, feeds, provenance spans, and
 * section summaries all derive from the exact same AST parse.
 */
export interface MarkdownBlock {
  /**
   * Collision-safe block identity (`block-<n>`), guaranteed disjoint from all
   * heading and TOC `#id` anchors so headings remain the sole owners of public
   * `#id` fragment targets.
   */
  id: string
  /**
   * Public heading `#id` slug (matching `toc[i].id` and `<hN id="...">`),
   * present when `kind === 'heading'` and `headingIds !== false`.
   */
  headingId?: string
  /** Top-level block kind. */
  kind: MarkdownBlockKind
  /** Heading level (1-6), present when `kind === 'heading'`. */
  depth?: number
  /** Trimmed raw Markdown source of this block. */
  markdown: string
  /** Rendered (and sanitized when `sanitize !== false`) HTML of this block. */
  html: string
  /** Plain readable text extracted from the rendered HTML (decoded entities). */
  text: string
  /** Readable prose text with `<pre>...</pre>` block code excluded (inline `<code>` spans stay part of prose). */
  proseText: string
  /** Nested annotatable units derived directly from `marked`'s token tree. */
  pieces: MarkdownBlockPiece[]
}

/**
 * Result of {@link parseMarkdownBlocks}: canonical top-level blocks plus the
 * concatenated document HTML and table of contents from the same parse.
 */
export interface ParsedMarkdownBlocks extends RenderedMarkdown {
  /** Top-level document blocks in document order (reference definitions excluded). */
  blocks: MarkdownBlock[]
}

/**
 * Allowed value types in a per-piece HTML attribute map.
 * `true` emits a bare boolean attribute (e.g. `data-mn-target`), `false`/`null`/`undefined`
 * omits the attribute, and strings/numbers are escaped once and quoted.
 */
export type MarkdownPieceAttributeValue = string | boolean | number | null | undefined

/**
 * Map of HTML attributes to attach to a single rendered Markdown piece opening tag.
 * Structurally compatible with `@molecule/app-margin-notes-html`'s `MarginNotesTargetAttrMap`.
 */
export type MarkdownPieceAttributeMap = Record<string, MarkdownPieceAttributeValue>

/**
 * Callback resolving render-time HTML attributes for each piece in a document.
 * Receives the piece (with its stable `id`, `kind`, `text`, `proseText`, and base `html`)
 * and its owning block.
 */
export type MarkdownPieceAttributesResolver = (
  piece: MarkdownBlockPiece,
  block: MarkdownBlock,
) => MarkdownPieceAttributeMap | null | undefined

/**
 * Per-piece HTML attributes accepted by `MarkedRenderOptions.pieceAttributes`:
 * either a static lookup keyed by stable `piece.id` (`Record` or `ReadonlyMap`)
 * or a resolver callback invoked for each piece during rendering.
 */
export type MarkdownPieceAttributes =
  | Record<string, MarkdownPieceAttributeMap | null | undefined>
  | ReadonlyMap<string, MarkdownPieceAttributeMap | null | undefined>
  | MarkdownPieceAttributesResolver

/**
 * Per-call rendering options accepted by the marked provider and
 * {@link parseMarkdownBlocks}. Extends `@molecule/app-markdown`'s
 * `MarkdownOptions` with optional `basePath` and render-time `pieceAttributes`.
 */
export interface MarkedRenderOptions extends MarkdownOptions {
  /**
   * Optional deployment base path (for example `'/docs/'` or `'/team/blog/'`)
   * prefixed onto root-relative Markdown links and images without
   * double-prefixing. Pass `'/'` or `''` to disable a configured provider
   * `basePath` for one call.
   */
  basePath?: string
  /**
   * Optional per-piece HTML attributes attached directly to rendered piece
   * opening tags (`<h1..h6>`, `<p>`, `<li>`, `<tr>`, `<pre>`, `<hr>`,
   * `<blockquote>`, `<section>`) at render time without post-hoc HTML string
   * surgery. Keyed by stable piece ID (`Record` or `ReadonlyMap`) or resolved
   * dynamically via `(piece, block) => attrs`.
   *
   * Every attribute name is validated before emission (`href`, `src`, `srcdoc`,
   * `formaction`, `xlink:href`, `id`, event handlers `on*`, and invalid HTML
   * attribute names throw `I18nError`), every value is escaped once, and
   * repeated identical text pieces, nested lists, blockquotes, and tables are
   * addressed unambiguously by AST token identity.
   */
  pieceAttributes?: MarkdownPieceAttributes
}

/**
 * Markdown provider returned by {@link createProvider}. Conforms to
 * `@molecule/app-markdown`'s `MarkdownProvider` while also accepting marked's
 * {@link MarkedRenderOptions}.
 */
export interface MarkedProvider extends MarkdownProvider {
  /**
   * Renders a markdown string into HTML.
   *
   * @param markdown - The markdown source string to render.
   * @param options - Optional rendering configuration.
   * @returns The rendered HTML and the document's table of contents.
   */
  render(markdown: string, options?: MarkedRenderOptions): RenderedMarkdown
}
