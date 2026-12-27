/**
 * Markdown provider for `@molecule/app-markdown`, backed by `marked`:
 * CommonMark + GitHub Flavored Markdown rendered to an HTML string,
 * synchronously, with no DOM and no UI framework. The same provider serves
 * a browser preview and a Node build step, so a static site generator can
 * render posts at build time with the bond the app already uses.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/app-markdown'
 * import { parseMarkdownBlocks, provider } from '@molecule/app-markdown-marked'
 *
 * setProvider(provider) // once, at startup (bonds.ts) — or in a build script
 *
 * const { html, toc } = requireProvider().render('## Hello\n\n| a | b |\n| - | - |\n| 1 | 2 |')
 * // html === '<h2 id="hello">Hello</h2>\n<table>…</table>'
 * // toc  === [{ id: 'hello', text: 'Hello', level: 2 }]
 *
 * // Single-parse canonical top-level blocks (articles, feeds, provenance, summaries):
 * // handles irregular fences, indented code, nested lists, reference links, and footnotes.
 * // Each block also exposes `proseText` (excluding `<pre>` code blocks while keeping inline
 * // `<code>`) and nested `pieces` (blockquote paragraphs, list items, table rows) directly
 * // from `marked`'s token tree.
 * const doc = parseMarkdownBlocks(
 *   '## Intro\n\n> Quoted line one.\n>\n> Quoted line two.\n\nSee [docs][ref].\n\n[ref]: https://example.com',
 * )
 * // doc.blocks[1].pieces => [
 * //   { id: 'block-1-p0', kind: 'blockquote-paragraph', proseText: 'Quoted line one.', ... },
 * //   { id: 'block-1-p1', kind: 'blockquote-paragraph', proseText: 'Quoted line two.', ... },
 * // ]
 * ```
 *
 * @remarks
 * - **Works in Node.** Nothing here touches `document` or `window`; render
 *   at build time (`node scripts/build.mjs`) exactly as in the browser. This
 *   is the provider to bond for prerendered and static sites.
 * - **Sanitization is by construction, and on by default.** With `sanitize`
 *   on, every raw HTML token in the source (`<script>`, `<b>`, an `onerror`
 *   attribute) is escaped to inert text, and a link or image whose URL
 *   {@link isSafeMarkdownUrl} refuses renders as its link text or alt text
 *   instead of an element. Only `http:`, `https:`, `mailto:`, `tel:`, `irc:`,
 *   `ircs:`, `xmpp:`, relative URLs and fragments are emitted. `sanitize: false`
 *   passes raw HTML and any other scheme through: reserve it for fully trusted,
 *   app-authored content, never for user- or model-generated markdown. A
 *   `javascript:` or `vbscript:` URL is dropped even then.
 * - **GFM is on by default** (tables, `~~strikethrough~~`, `- [x]` task
 *   lists, bare-URL autolinks). `gfm: false` per call or in the config gives
 *   plain CommonMark.
 * - **GFM footnotes** (`x[^1]` and `[^1]: note`) render one labelled
 *   `data-footnotes` section: each reference is a numbered `sup` link, each
 *   note carries one back link per reference, and the section and back-link
 *   labels come from `t()` so they follow the active locale.
 * - **Honored options:** `gfm`, `sanitize`, `breaks` (a single newline in a
 *   paragraph becomes `<br>`), `linkTarget` (`_blank` also adds
 *   `rel="noopener noreferrer"`; `_self` and unset emit no `target`), and
 *   `elementAttributes` (extra attributes per element, values escaped once;
 *   `href`, `src`, `id` and `on*` are refused before rendering; `footnotes`
 *   reaches the footnote section). `components`
 *   is a React-only concept: this provider throws an `I18nError` when it is
 *   set, because the result is an HTML string, and points at
 *   `elementAttributes`. Headings get slug `id`s (duplicates get `-2`, `-3`,
 *   …) and `result.toc` lists them, so anchors resolve; `headingIds: false` in
 *   the config turns both off. Fenced code carries a `language-*` class,
 *   highlighter-ready; colorizing is the app's concern.
 * - **Single-parse blocks, `proseText`, and nested `pieces`.** `parseMarkdownBlocks()`
 *   returns canonical top-level blocks alongside the full document `html` and `toc`
 *   from one `marked` parse. Every block provides `text` (plain text with inline tags
 *   stripped cleanly so punctuation stays tight), `proseText` (readable prose with
 *   `<pre>...</pre>` block code excluded while inline `<code>` spans remain part of
 *   prose), and `pieces` (nested annotatable units such as `blockquote-paragraph`,
 *   `list-item`, and `table-row` with stable deterministic ids derived directly from
 *   the token tree).
 * - **Malformed markdown never throws.** An unclosed `**`, a broken `[link](`
 *   or a half-open code fence renders as readable text.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
