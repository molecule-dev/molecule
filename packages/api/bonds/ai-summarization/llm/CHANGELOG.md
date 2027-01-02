# @molecule/api-ai-summarization-llm

## 1.9.0

### Minor Changes

- Give semantic headings sole ownership of HTML id anchors with duplicate-ID and composed verifyPublishedSite checks, validate summary metadata before cache admission, and remove the untyped index signature from StaticSitePost.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Use geometric phone active-section selection in margin-notes-html, emit named ForwardRefExoticComponent prop types in app-ui-react, permit empty object destructuring in Playwright fixtures in eslint-config, and tighten package documentation contracts.

## 1.8.1

### Patch Changes

- Improve offline keyless cache matching across policy-tagged and wrapped providers and clarify input.focus versus options.prompt transport behavior.

## 1.8.0

### Minor Changes

- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.
- Add typed summary and provenance publication helpers, render-time markdown piece attributes, and improved Sprites directory ownership handling.
- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

### Patch Changes

- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.

## 1.7.2

### Patch Changes

- Add strict calendar date validation, bounded batch summarization with in-flight deduplication, explicit transcript publication artifacts, strict-CSP margin-notes rendering, and HTML-parsed local deployment URL verification.

## 1.7.1

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.7.0

### Minor Changes

- Fix desktop gutter offset alignment and omit empty note kind switches in margin-notes-html, add ordered fallback providers, prompt provenance, and AbortSignal cancellation to strict summarization, and document built-in user auth status codes.

## 1.6.0

### Minor Changes

- Add strict cap-enforced summarization helpers and document behavioral guarantees.

## 1.5.0

### Minor Changes

- Add hard `maxCharacters` constraint enforcement, Unicode code point counting, cache key invalidation, and effective constraint reporting for AI summarization.

## 1.4.1

### Patch Changes

- Revalidate cached and custom-provider summaries under `strictCap` and recognize common non-Latin terminal sentence punctuation.

## 1.4.0

### Minor Changes

- Report provider-resolved model provenance on summarization results and cache entries, segment sentences with `Intl.Segmenter`, and add `onCapFailure: 'empty'` (defaulted under `strictCap: true`) so unusable capped completions return empty results instead of throwing.

## 1.3.4

### Patch Changes

- Skip redundant file writes in `createFileSummaryCache.save()` when cached summaries have not changed.

## 1.3.3

### Patch Changes

- Stabilize phone margin-notes reading anchor against panel height changes, tighten Codex Markdown role/model attribution with Go parity, expand browser globals for public scripts, and update article and summarization Quick Starts.

## 1.3.2

### Patch Changes

- Lead package docs with concise, runnable quick-start examples and update the Molecule IDE transcript package description to reflect Markdown support.
- Use IntersectionObserver and the unobscured viewport above the bottom bar for phone section tracking in margin-notes-html, and keep Quick Starts concise and standalone-compilable.

## 1.3.1

### Patch Changes

- Match MarginNotes container width gap (2rem) to its flex gap, expose data-has-notes on the root element, and clarify Markdown transcript export and committed summary cache usage in package documentation.

## 1.3.0

### Minor Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.2.0

### Minor Changes

- Persist model metadata and add offline cache-only support to summarizeCached, and document keyless custom baseUrl support in the OpenAI bond.

## 1.1.4

### Patch Changes

- Requires `@molecule/api-ai-summarization` 1.1.0 (`attempts`, `maxWords`, `sentences`, `withinCap`) or later, the first release that declares what it uses.

## 1.1.2

### Patch Changes

- 0b07324: `createProvider({ aiProvider, model })` builds the same LLM summarizer over an explicitly injected `ai` provider (how molecule.dev's hosted summarization service runs it) with a default model; the module-level `provider` is unchanged.

## 1.1.1

### Patch Changes

- 8edbd22: Summaries are plain text (markdown the model adds is removed) and the model is asked for a length under the cap, so answers stop landing exactly on it.

## 1.1.0

### Minor Changes

- 1413248: Hard word/sentence caps enforced in code (whole sentences only, re-asks when long), plus a file cache keyed by a hash of the text.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai@1.0.1
  - @molecule/api-ai-summarization@1.0.1
  - @molecule/api-i18n@1.0.1
