# @molecule/api-ai-summarization

## 1.7.0

### Minor Changes

- Give semantic headings sole ownership of HTML id anchors with duplicate-ID and composed verifyPublishedSite checks, validate summary metadata before cache admission, and remove the untyped index signature from StaticSitePost.

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.

## 1.6.0

### Minor Changes

- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.

## 1.5.1

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.5.0

### Minor Changes

- Fix desktop gutter offset alignment and omit empty note kind switches in margin-notes-html, add ordered fallback providers, prompt provenance, and AbortSignal cancellation to strict summarization, and document built-in user auth status codes.

## 1.4.0

### Minor Changes

- Add strict cap-enforced summarization helpers and document behavioral guarantees.

## 1.3.0

### Minor Changes

- Add hard `maxCharacters` constraint enforcement, Unicode code point counting, cache key invalidation, and effective constraint reporting for AI summarization.

## 1.2.0

### Minor Changes

- Report provider-resolved model provenance on summarization results and cache entries, segment sentences with `Intl.Segmenter`, and add `onCapFailure: 'empty'` (defaulted under `strictCap: true`) so unusable capped completions return empty results instead of throwing.

## 1.1.3

### Patch Changes

- Use IntersectionObserver and the unobscured viewport above the bottom bar for phone section tracking in margin-notes-html, and keep Quick Starts concise and standalone-compilable.

## 1.1.2

### Patch Changes

- `hasProvider()` answers `true` for a provider bonded by name when it is the only one, the provider `getProvider()` returns. It answered `false` for it, so code that runs only when `hasProvider()` is `true` never ran.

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
  - @molecule/api-bond@1.0.1
  - @molecule/api-i18n@1.0.1
