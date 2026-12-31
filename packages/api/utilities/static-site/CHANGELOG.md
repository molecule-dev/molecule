# @molecule/api-static-site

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
