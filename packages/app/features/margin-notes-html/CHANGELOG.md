# @molecule/app-margin-notes-html

## 1.10.0

### Minor Changes

- Give semantic headings sole ownership of HTML id anchors with duplicate-ID and composed verifyPublishedSite checks, validate summary metadata before cache admission, and remove the untyped index signature from StaticSitePost.

### Patch Changes

- Fix cross-attempt summary model attribution and public error redaction, reserve complete document anchor namespaces, enforce atomic booking overlap and optimistic updates, normalize nested edit tool aliases, reject empty static verification outputs, and remove remaining documentation em-dashes.
- Use geometric phone active-section selection in margin-notes-html, emit named ForwardRefExoticComponent prop types in app-ui-react, permit empty object destructuring in Playwright fixtures in eslint-config, and tighten package documentation contracts.
- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.9.0

### Minor Changes

- Fix scrolled multi-note desktop alignment and nested target spacing, add scroll and painted-style verification helpers in ./testing, and expand browser contract documentation.

## 1.8.0

### Minor Changes

- Add dependency-isolated annotated static publishing (`./annotated`) and margin-notes Playwright assertions (`./testing`), fix mobile margin-notes scroll and light-theme dark-OS contrast, and clarify core AI, resource, routing, editor, and ClassMap contracts.
- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.
- Add typed summary and provenance publication helpers, render-time markdown piece attributes, and improved Sprites directory ownership handling.

### Patch Changes

- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.
- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

## 1.7.1

### Patch Changes

- Add strict calendar date validation, bounded batch summarization with in-flight deduplication, explicit transcript publication artifacts, strict-CSP margin-notes rendering, and HTML-parsed local deployment URL verification.

## 1.7.0

### Minor Changes

- Add typed inner-target attribute builder, idempotent merge, and single-escape serializer helpers to `@molecule/app-margin-notes-html`, make an explicitly empty `summarizers: []` cache-first and network-free by default in `@molecule/api-ai-summarization-llm`, and publish concise API contracts across summarization, resource, query, routing, UI, and E2E fixture packages.

## 1.6.5

### Patch Changes

- Fix desktop gutter offset alignment and omit empty note kind switches in margin-notes-html, add ordered fallback providers, prompt provenance, and AbortSignal cancellation to strict summarization, and document built-in user auth status codes.

## 1.6.4

### Patch Changes

- Widen exported CSS and script declarations to string and document compact behavioral guarantees.

## 1.6.3

### Patch Changes

- Clarify option contracts, layout behavior, and runnable Quick Start documentation.

## 1.6.2

### Patch Changes

- Resolve CSS expressions for `--mn-sticky-top` through browser layout on resize, prevent empty pinned blocks from showing a dismissal-only panel, and document mobile interactions.

## 1.6.1

### Patch Changes

- Document all CSS custom properties, data-mn-* DOM hooks, hover tint placement, and alignment mode selection in the package reference.

## 1.6.0

### Minor Changes

- Resolve dense-annotation desktop alignment collisions with target spacing (`collision: 'space-targets' | 'stack'`) and document the concise runtime contract.

## 1.5.0

### Minor Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.

## 1.4.0

### Minor Changes

- Support `targetsInHtml` inner-element note targets (`marginNotesTargetAttrs`), anchor-based IntersectionObserver phone section tracking, row-preserving phone tap pinning, unified tap/Escape/button dismissal, and mandatory stylesheet documentation

## 1.3.2

### Patch Changes

- Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.

## 1.3.1

### Patch Changes

- Clarify package Quick Starts, configuration options, CSS custom properties, and browser behavior documentation.

## 1.3.0

### Minor Changes

- Render each canonical margin note once and move it responsively between gutter and phone panel with explicit section support, accept non-void promise retries safely in LoadErrorBanner across all UI frameworks, and preserve Markdown horizontal rules in Codex transcript exports.

### Patch Changes

- Stabilize phone margin-notes reading anchor against panel height changes, tighten Codex Markdown role/model attribution with Go parity, expand browser globals for public scripts, and update article and summarization Quick Starts.

## 1.2.1

### Patch Changes

- Lead package docs with concise, runnable quick-start examples and update the Molecule IDE transcript package description to reflect Markdown support.
- Use IntersectionObserver and the unobscured viewport above the bottom bar for phone section tracking in margin-notes-html, and keep Quick Starts concise and standalone-compilable.

## 1.2.0

### Minor Changes

- Add optional `groupKey` and `merge` identity controls on `MarginNote` so distinct sections with identical note HTML stay separate when needed.

## 1.1.1

### Patch Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.

## 1.1.0

### Minor Changes

- Align margin notes to inner content headings past decorative marks and wrappers, clear empty-section phone panels and support block tap-to-pin in React, add optional barLabel in margin-notes-html, and avoid dynamic import.meta.env access in app-ui-tailwind SSR.

## 1.0.11

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.0.10

### Patch Changes

- A margin mark with no accessible name is now hidden from assistive technology instead of announced as an unnamed image.

## 1.0.8

### Patch Changes

- On a phone the notes panel takes at most 30% of the screen height, and a tapped paragraph that the opening panel would cover scrolls clear of it, so a second tap on the same paragraph always reaches it.

## 1.0.7

### Patch Changes

- A note of a `tap` kind (about one paragraph) no longer carries a layout row into the next section, so that section's summary sits beside its own heading instead of under the previous section's.

## 1.0.6

### Patch Changes

- Docs: the stylesheet goes before the site's own CSS so the site's overrides win, and a table of the `data-mol-id` selector for every part of the layout, for tests.

## 1.0.5

### Patch Changes

- The phone bar reserves its height at the end of the page, not just the article, so a footer or anything else below the notes is no longer covered by the open panel; the reserved height follows the bar as it resizes.

## 1.0.4

### Patch Changes

- Notes carry their accent as an inset rounded bar inside the note instead of a border-left.

## 1.0.3

### Patch Changes

- A prompt that produced several paragraphs is shown once, and a prompt spanning two sections no longer carries a section's summary into the previous section.

## 1.0.2

### Patch Changes

- 3c2cc98: A tap-kind note (e.g. prompts) now follows the section being read in the phone panel once its switch is on, instead of waiting for a tap.

## 1.0.1

### Patch Changes

- cce2f84: A section's notes share one row for the whole section, so a sticky summary stays pinned until the section ends.
