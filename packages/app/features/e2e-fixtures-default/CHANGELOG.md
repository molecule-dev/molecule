# @molecule/app-e2e-fixtures-default

## 1.3.1

### Patch Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.3.0

### Minor Changes

- Match allowed console errors against both message text and source URL, and add scoped expected HTTP response verification.

## 1.2.10

### Patch Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.

## 1.2.9

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.2.8

### Patch Changes

- Updated dependencies
  - @molecule/app-e2e-playwright@1.1.1

## 1.2.7

### Patch Changes

- Prepare the managed browser before the first Playwright launch and keep request-only tests browser-free.
- Types preview test APIs and supports asynchronous disposal of preview HTTP responses.
- Updated dependencies
  - @molecule/app-e2e-playwright@1.1.0

## 1.2.6

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.2.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.3

### Patch Changes

- 41be3f3: Correct code fences in generated browser fixture documentation.

## 1.2.2

### Patch Changes

- rrweb DOM recording is now opt-in via MOL_E2E_RRWEB=1. The injected loader ran in the addInitScript phase where document.head can be null (pageerror on every page, failing every console-guarded test fleet-wide) and loaded rrweb from unpkg, which billing/pricing pages' CSP blocks with a console.error per load. Videos record either way.

## 1.2.1

### Patch Changes

- rrweb DOM-recording is now opt-in via `MOL_E2E_RRWEB=1`. On by default it failed console-guarded tests fleet-wide: the loader ran in the init phase where `document.head` can be null (a pageerror on every page), and its unpkg load is blocked by billing/pricing pages' CSP (a console.error per load). The loader keeps both guards for whoever opts in; videos record either way.

## 1.2.0

### Minor Changes

- Automatic rrweb DOM-replay recording in every test; events ship as Playwright attachments for the replay reporter.

## 1.1.3

### Patch Changes

- 9972849: Every Playwright test now records rrweb DOM-mutation events alongside the video. The events are a few KB of JSON saved as `rrweb-events.json` in the test's output dir, and can be replayed deterministically through the rrweb player in the replay viewer's "DOM replay" mode — enabling programmatic DOM inspection that video cannot provide.

## 1.1.2

### Patch Changes

- 76defaf: Docs: a molecule sandbox runs the specs on its own Chromium through the playwright bond; the preview bond is the opt-in for driving the live IDE tab and fails fast when no tab is attached.

## 1.1.0

### Minor Changes

- 3ebc09a: `page.setViewportSize()` now survives a navigation: the size is re-applied after every `goto`, `reload`, `goBack` and `goForward`, so a spec that sets a phone width keeps measuring at that width. The re-apply warns rather than throwing when the host does not honour it, and `page.viewportSize()` reports the size actually in effect.

## 1.0.2

### Patch Changes

- b5bd9f8: `test` and `expect` now come from `@molecule/app-e2e`, so the same specs run on real browsers locally and against the live preview inside a molecule sandbox.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
