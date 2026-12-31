/**
 * Markdown provider for `@molecule/app-markdown`, backed by `marked`:
 * CommonMark + GitHub Flavored Markdown rendered synchronously to sanitized
 * HTML with no DOM and no UI framework (works identically in Node build steps
 * and browser previews).
 *
 * Exports `provider`, `createProvider(config?)`, `parseMarkdownBlocks(markdown, options?, config?)`,
 * `escapeHtml(text)`, and types `MarkedConfig`, `MarkedRenderOptions`, `MarkedProvider`,
 * `ParsedMarkdownBlocks`, `MarkdownBlock`, `MarkdownBlockKind`, `MarkdownBlockPiece`,
 * `MarkdownBlockPieceKind`, `MarkdownPieceAttributeValue`, `MarkdownPieceAttributeMap`,
 * `MarkdownPieceAttributesResolver`, and `MarkdownPieceAttributes`.
 *
 * `parseMarkdownBlocks(markdown, options?, config?)` parses a document once and
 * returns `ParsedMarkdownBlocks`:
 * `{ blocks: MarkdownBlock[]; html: string; toc: TocEntry[] }` (extending
 * `RenderedMarkdown`, where `html === blocks.map((b) => b.html).join('')` and
 * `toc` holds `{ id, text, level }[]` in document order).
 *
 * `MarkdownBlock` fields:
 * - `id: string`: deterministic unique ID across the document. Headings use
 *   their slug ID (deduplicated with `-2`, `-3`, ... when `headingIds !== false`);
 *   non-heading blocks use `block-<index>`. All heading IDs are reserved first,
 *   so generated `block-<n>` IDs and nested piece IDs never collide with a
 *   heading slug (such as `# Block 1`) regardless of order.
 * - `kind: MarkdownBlockKind`: `'heading' | 'paragraph' | 'code' | 'blockquote' | 'list' | 'table' | 'hr' | 'html' | 'footnotes' | 'other'`.
 * - `depth?: number`: heading level `1` through `6` (present only when `kind === 'heading'`).
 * - `markdown: string`: trimmed raw Markdown source for the block.
 * - `html: string`: rendered HTML for the block (sanitized when `sanitize !== false`).
 * - `text: string`: plain text from `html` (keeps `<img alt="...">`, strips inline
 *   phrasing tags without adding spaces around punctuation, separates block and
 *   `<br>` tags with spaces, decodes HTML entities).
 * - `proseText: string`: readable prose excluding `<pre>...</pre>` block code
 *   (`''` for `kind === 'code'`) while keeping inline `<code>` spans.
 * - `pieces: MarkdownBlockPiece[]`: nested annotatable units captured during the
 *   same render pass. Leaf blocks (`heading`, `paragraph`, `code`, `hr`, `html`,
 *   `footnotes`, `other`) emit one piece with `id === block.id`. Container blocks
 *   emit nested pieces with unique deterministic IDs `${block.id}-p${index}`
 *   (suffixed `-2`, `-3`, ... if reserved): `blockquote` walks inner paragraphs
 *   (`'blockquote-paragraph'`), lists (`'list-item'`), tables (`'table-row'`),
 *   headings (`'heading'`), code (`'code'`, `proseText: ''`), and nested quotes;
 *   `list` emits one `'list-item'` per top-level `<li>`; `table` emits one
 *   `'table-row'` for the header `<tr>` followed by each body `<tr>`.
 *
 * `MarkdownBlockPiece` fields: `{ id: string; kind: MarkdownBlockPieceKind; html: string; text: string; proseText: string }`,
 * where `MarkdownBlockPieceKind` is `'heading' | 'paragraph' | 'blockquote-paragraph' | 'list-item' | 'table-row' | 'code' | 'other'`.
 *
 * Render-time per-piece annotation (`options.pieceAttributes`): pass a
 * `Record<pieceId, MarkdownPieceAttributeMap>`, a `ReadonlyMap`, or a
 * `(piece, block) => MarkdownPieceAttributeMap | null | undefined` callback to
 * `parseMarkdownBlocks` (or `provider.render`). Attributes attach directly to
 * each piece's rendered opening tag by AST token identity (never post-hoc
 * `indexOf` or regex string surgery), so repeated identical paragraphs, nested
 * lists, blockquotes, and identical table rows annotate unambiguously.
 * Boolean `true` emits a bare HTML attribute (`data-mn-target`), `false`/`null`/`undefined`
 * omits it, strings and numbers are escaped once, `class` merges with
 * `elementAttributes`, and `href`, `src`, `srcdoc`, `formaction`, `xlink:href`,
 * `id`, `on*`, and invalid attribute names throw `I18nError`.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/app-markdown'
 * import { parseMarkdownBlocks, provider } from '@molecule/app-markdown-marked'
 *
 * setProvider(provider) // once, at startup (bonds.ts) or in a build script
 *
 * const { html, toc } = requireProvider().render('## Hello\n\n| a | b |\n| - | - |\n| 1 | 2 |')
 * // html === '<h2 id="hello">Hello</h2>\n<table>...</table>'
 * // toc  === [{ id: 'hello', text: 'Hello', level: 2 }]
 *
 * // Single-parse blocks with safe render-time per-piece attributes:
 * const doc = parseMarkdownBlocks('> Quote one.\n>\n> Quote two.', {
 *   pieceAttributes: (piece) =>
 *     piece.id === 'block-0-p1'
 *       ? { 'data-mn-target': true, 'data-mn-notes': 'n1', tabindex: '0', 'data-mn-marked': true }
 *       : undefined,
 * })
 * console.log(html.length, toc.length, doc.blocks[0]?.html)
 * ```
 *
 * @example
 * ```typescript
 * // Static pieceAttributes map by piece ID across repeated identical pieces and reference links:
 * import { parseMarkdownBlocks } from '@molecule/app-markdown-marked'
 *
 * const md = [
 *   '## Intro',
 *   '',
 *   '- Same item',
 *   '  - Nested child',
 *   '- Same item',
 *   '',
 *   'See [docs][ref].',
 *   '',
 *   '[ref]: https://example.com',
 * ].join('\n')
 *
 * const base = parseMarkdownBlocks(md)
 * const secondItemId = base.blocks[1]!.pieces[1]!.id // 'block-1-p1'
 * const annotated = parseMarkdownBlocks(md, {
 *   pieceAttributes: {
 *     [secondItemId]: { 'data-mn-target': true, 'data-mn-notes': 'p2', tabindex: '0' },
 *   },
 * })
 * console.log(annotated.blocks[1]!.html, annotated.blocks[2]!.html)
 * ```
 *
 * @remarks
 * - **Works in Node and browser:** touches neither `document` nor `window`, so
 *   static-site build scripts and browser previews use the same provider.
 * - **Sanitization is on by default (`sanitize: true`):** every raw HTML token
 *   in the source (`<script>`, `<b>`, `onerror=...`) is escaped to inert text
 *   via `escapeHtml`, and any link or image URL refused by `isSafeMarkdownUrl`
 *   renders as its inner link text or alt text instead of `<a>`/`<img>`. Allowed
 *   schemes are `http:`, `https:`, `mailto:`, `tel:`, `irc:`, `ircs:`, `xmpp:`,
 *   relative URLs, and fragments; spaces in URLs are percent-encoded (`%20`).
 *   `sanitize: false` passes raw HTML and other schemes through (for trusted
 *   app-authored content only), while `javascript:` and `vbscript:` links and
 *   images are still refused.
 * - **Links, `basePath`, and HTML rendering:** `linkTarget: '_blank'` adds
 *   `target="_blank" rel="noopener noreferrer"`; `'_self'` or unset emits no
 *   `target`. Passing `basePath` (for example `'/docs/'` or `'/team/blog/'`) on
 *   `createProvider`, `render`, or `parseMarkdownBlocks` prefixes root-relative
 *   Markdown links and images (`/about/` -> `/docs/about/`) across `html`,
 *   `blocks`, and `pieces` without double-prefixing paths that already start
 *   with `basePath`, and leaves external URLs, protocol-relative URLs,
 *   relative paths, fragments, and `mailto:`/`tel:` links untouched. Reference
 *   link definitions (`[id]: url`) and GFM footnotes (`[^1]` / `[^1]: note`)
 *   resolve across every block in `parseMarkdownBlocks` because `tokens.links`
 *   is preserved during per-block rendering, and the `footnotes` block is
 *   placed last so `doc.html` matches `provider.render()`.
 * - **GFM and footnotes:** GFM is enabled by default (tables, strikethrough,
 *   task lists, autolinks; disable with `gfm: false`). Footnotes render one
 *   `<section data-footnotes>` whose section and back-link labels come from
 *   `t()` in `@molecule/app-i18n`.
 * - **Options and errors:** honors `gfm`, `sanitize`, `breaks` (single newline
 *   becomes `<br>`), `linkTarget`, and `elementAttributes` (attributes are
 *   validated before rendering: `href`, `src`, `id`, and `on*` throw; `code.class`
 *   merges with `language-<lang>` on fenced code blocks; `footnotes` targets the
 *   footnote `<section>`). Setting `components` throws `I18nError` because this
 *   provider returns an HTML string. Config-only options on `createProvider` /
 *   `parseMarkdownBlocks` are `headingIds` (default `true`; `false` disables
 *   heading `id`s and leaves `toc` empty) and `slugify` (custom base slugger;
 *   duplicate suffixes `-2`, `-3`, ... still apply).
 * - **Malformed Markdown never throws:** unclosed emphasis, broken links, and
 *   half-open fences render as readable text.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
