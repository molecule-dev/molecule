# @molecule/api-static-site

## 1.2.0

### Minor Changes

- Add the ./testing conformance suite subpath, per-post sectionPolicy callbacks on ./annotated, follow-mode default for provenance mobile notes, and expanded integration documentation.

## 1.1.0

### Minor Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.
- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

### Patch Changes

- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.

## 1.0.3

### Patch Changes

- Add strict calendar date validation, bounded batch summarization with in-flight deduplication, explicit transcript publication artifacts, strict-CSP margin-notes rendering, and HTML-parsed local deployment URL verification.
- Updated dependencies
  - @molecule/api-static-verify@1.1.2

## 1.0.2

### Patch Changes

- Document default configuration values, route templates, post ordering, and dev server port defaults in package JSDoc and README.

## 1.0.1

### Patch Changes

- Harden output directory validation, RFC 3339 Atom timestamp parsing, emitted-only feed and llms.txt links, and live-reload dev server shutdown handling.

## 1.0.0

- Initial release with static site build orchestration, config and URL normalization, feed/sitemap/manifest emission, and a live-reload preview server under `./dev`.
- Drain in-flight initial builds cleanly and keep signal handlers active across repeated `SIGTERM`/`SIGINT` signals during dev-server shutdown.
- Harden build and dev-server runtime safety: resolve relative directory overrides against `rootDir`, reject canonical/symlink output overlaps with source directories, keep `.env` loading isolated through verification, make `defaultRender()` promise-aware, derive `llms.txt` links from emitted Markdown copies, emit RFC 4287 Atom author/timestamp metadata, unwind dev-server startup failures cleanly, and await queued rebuilds accurately.
- Reject non-directory and `src`/`.git`/`node_modules` output targets, freeze site config across build hooks, settle synchronous build throws cleanly in `createRebuildQueue`, reject invalid calendar dates in Atom timestamps, and gate `llms.txt` HTML links on emitted pages.
