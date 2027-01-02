# @molecule/app-markdown-marked

## 1.6.0

### Minor Changes

- Give semantic headings sole ownership of HTML id anchors with duplicate-ID and composed verifyPublishedSite checks, validate summary metadata before cache admission, and remove the untyped index signature from StaticSitePost.

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.

## 1.5.1

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.5.0

### Minor Changes

- Add typed summary and provenance publication helpers, render-time markdown piece attributes, and improved Sprites directory ownership handling.

## 1.4.0

### Minor Changes

- Add optional `basePath` support to prefix root-relative Markdown links and images without double-prefixing.

## 1.3.1

### Patch Changes

- Reserve unique generated block and piece identifiers across headings, fallback blocks, and nested pieces in `parseMarkdownBlocks`.

## 1.3.0

### Minor Changes

- Fix inline HTML tag spacing in `parseMarkdownBlocks()` plain text extraction and expose `proseText` (excluding `<pre>` code blocks) plus nested `pieces` directly from the token tree.

## 1.2.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.1.0

### Minor Changes

- Render the shared markdown DOM: `irc:`, `ircs:` and `xmpp:` links, real ids for non-Latin headings, no `target` for `linkTarget: '_self'`, titles escaped once, spaces in URLs encoded, and `elementAttributes`; `components` now throws, and `isSafeUrl` and `slugify` are deprecated in favour of the core functions.
