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
 * | Output / contract | Shape & runtime behavior |
 * |---|---|
 * | `parseMarkdownBlocks(md, opts?, cfg?)` | `{ blocks: MarkdownBlock[], html: string, toc: TocEntry[] }` (`html === blocks.map((b) => b.html).join('')`, `toc` is `{ id, text, level }[]`) |
 * | `MarkdownBlock` fields | `{ id, headingId?, kind, depth?, markdown, html, text, proseText, pieces }` (`id`: `block-<n>`, disjoint from heading `#id`s; `headingId`: slug) |
 * | `MarkdownBlockKind` | `'heading' \| 'paragraph' \| 'code' \| 'blockquote' \| 'list' \| 'table' \| 'hr' \| 'html' \| 'footnotes' \| 'other'` |
 * | `MarkdownBlockPiece` fields | `{ id, kind, html, text, proseText }` (`kind`: `'heading' \| 'paragraph' \| 'blockquote-paragraph' \| 'list-item' \| 'table-row' \| 'code' \| 'other'`) |
 * | Nested piece IDs | Leaf blocks emit 1 piece (`id === block.id`); containers (`blockquote`, `list`, `table`) emit `${block.id}-p<index>` (`-2`, `-3`, ... if reserved) |
 * | Rendered HTML output | Synchronous sanitized HTML (`sanitize: true` escapes raw HTML & strips unsafe URLs to text; `text` decodes entities & keeps `<img alt>`; `proseText` omits `<pre>` code blocks) |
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
 * ### Behavioral Guarantees
 *
 * - **Single-parse block fields (`parseMarkdownBlocks`):** returns `{ blocks, html, toc }` where `html === blocks.map((b) => b.html).join('')` and `toc` lists `{ id, text, level }[]`. Each `MarkdownBlock` carries `{ id, headingId?, kind, depth?, markdown, html, text, proseText, pieces }`: every `block.id` uses a collision-safe `block-<n>` identity strictly disjoint from all heading/TOC `#id` anchors, while headings expose their slug on `headingId` (matching `toc[i].id` and `<hN id="...">` when `headingIds !== false`).
 * - **Nested pieces (`block.pieces`):** each `MarkdownBlockPiece` has `{ id, kind, html, text, proseText }`. Leaf blocks emit 1 piece (`id === block.id`). Container blocks emit `${block.id}-p<index>` pieces: `blockquote` walks inner `'blockquote-paragraph'`, `'list-item'`, `'table-row'`, `'heading'`, `'code'` (`proseText: ''`), and nested quotes; `list` emits per top-level `<li>`; `table` emits header `<tr>` then body `<tr>`.
 * - **Rendered HTML output & text extraction:** renders synchronously with zero `document`/`window` access (identical in Node builds and browsers). `sanitize: true` (default) escapes raw HTML via `escapeHtml` and strips refused link/image URLs to inner/alt text (`http:`, `https:`, `mailto:`, `tel:`, `irc:`, `ircs:`, `xmpp:`, relative, fragment; `javascript:`/`vbscript:` refused even when `sanitize: false`). `text` keeps `<img alt>` and decodes entities; `proseText` strips `<pre>` block code while keeping inline `<code>`.
 * - **Render-time `pieceAttributes`:** pass `Record<pieceId, attrs>`, `ReadonlyMap`, or `(piece, block) => attrs` to `parseMarkdownBlocks` or `provider.render`. Attributes attach to piece opening tags by AST token identity (never regex/string surgery) so duplicate paragraphs, nested lists, and identical table rows annotate uniquely. `true` emits bare attrs, `false`/`null`/`undefined` omits, values escape once, `class` merges with `elementAttributes`, and `href`/`src`/`srcdoc`/`formaction`/`xlink:href`/`id`/`on*`/invalid names throw `I18nError`.
 * - **Links, `basePath`, GFM & footnotes:** `basePath` prefixes root-relative links/images across `html`, `blocks`, and `pieces` without double-prefixing; `linkTarget: '_blank'` adds `rel="noopener noreferrer"`; reference links and GFM footnotes (`<section data-footnotes>` via `@molecule/app-i18n` `t()`) resolve across blocks with `footnotes` last so `doc.html` matches `provider.render()`. `gfm: true` default; malformed Markdown never throws.
 * - **Options & errors:** `createProvider(config?)` and `parseMarkdownBlocks` honor `gfm`, `sanitize`, `breaks`, `linkTarget`, `basePath`, `elementAttributes` (`code.class` merges with `language-<lang>`), `headingIds` (default `true`; `false` leaves `toc` empty), and `slugify`; setting `components` throws `I18nError`.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
