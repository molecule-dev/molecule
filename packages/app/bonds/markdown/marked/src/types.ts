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
 * Per-call rendering options accepted by the marked provider and
 * {@link parseMarkdownBlocks}. Extends `@molecule/app-markdown`'s
 * `MarkdownOptions` with an optional `basePath` override.
 */
export interface MarkedRenderOptions extends MarkdownOptions {
  /**
   * Optional deployment base path (for example `'/docs/'` or `'/team/blog/'`)
   * prefixed onto root-relative Markdown links and images without
   * double-prefixing. Pass `'/'` or `''` to disable a configured provider
   * `basePath` for one call.
   */
  basePath?: string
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
