# @molecule/api-agent-transcript-autodetect

## 1.4.2

### Patch Changes

- Keep persistent summary caches active across online and keyless builds with a filesystem roundtrip helper, preserve short-section phone reading-line ownership in margin-notes-html, forward root attributes on EmptyState across all five framework UI kits, allow proven client pathname predicates in prefer-generated-client, and tighten companion and resource documentation contracts.

## 1.4.1

### Patch Changes

- Improve runtime handling, edit excerpts, and first-read documentation contracts.

## 1.4.0

### Minor Changes

- Harden publication and transcript boundaries, add static dev-server root subpath redirects, and surface compact behavioral contracts in package docs.

## 1.3.12

### Patch Changes

- Add strict calendar date validation, bounded batch summarization with in-flight deduplication, explicit transcript publication artifacts, strict-CSP margin-notes rendering, and HTML-parsed local deployment URL verification.

## 1.3.11

### Patch Changes

- Document concise behavioral guarantees and compact Quick Start examples in package references.
- Updated dependencies
  - @molecule/api-agent-transcript-claude-code@1.0.5
  - @molecule/api-agent-transcript-codex@1.1.6
  - @molecule/api-agent-transcript-molecule-ide@1.1.3

## 1.3.10

### Patch Changes

- Shorten the Quick Start example in package documentation while preserving multi-harness format and label details.

## 1.3.9

### Patch Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.
- Updated dependencies
  - @molecule/api-agent-transcript-claude-code@1.0.4
  - @molecule/api-agent-transcript-codex@1.1.5
  - @molecule/api-agent-transcript-molecule-ide@1.1.2

## 1.3.8

### Patch Changes

- Document exact limits, defaults, return shapes, and runtime contracts in module-level JSDoc.
- Updated dependencies
  - @molecule/api-agent-transcript-codex@1.1.4

## 1.3.7

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-codex@1.1.3

## 1.3.6

### Patch Changes

- Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.
- Updated dependencies
  - @molecule/api-agent-transcript-codex@1.1.2

## 1.3.5

### Patch Changes

- Forward id, aria-label, and aria-labelledby onto TagInput across all five UI frameworks and add concise runnable Quick Start examples for margin notes, agent transcripts, and text provenance packages.
- Updated dependencies
- Updated dependencies
  - @molecule/api-agent-transcript-codex@1.1.1

## 1.3.4

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @molecule/api-agent-transcript-codex@1.1.0
  - @molecule/api-agent-transcript-molecule-ide@1.1.1

## 1.3.3

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-molecule-ide@1.1.0

## 1.3.2

### Patch Changes

- Match MarginNotes container width gap (2rem) to its flex gap, expose data-has-notes on the root element, and clarify Markdown transcript export and committed summary cache usage in package documentation.

## 1.3.1

### Patch Changes

- Add model-agnostic offline cache lookup to `@molecule/api-ai-summarization-llm`, single-parse `parseMarkdownBlocks` to `@molecule/app-markdown-marked`, `lazyPage.preload()` for flash-free SSR hydration to routing bonds, multi-paragraph prompt parsing to `@molecule/api-agent-transcript-claude-code`, and safer quick-start examples in provenance and margin-notes packages.
- Updated dependencies
  - @molecule/api-agent-transcript-claude-code@1.0.3

## 1.3.0

### Minor Changes

- Add realpath-contained readTranscriptFiles helper to autodetect, update transcript and provenance docs, and extract model metadata and diff writes in markdown-chat.

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-markdown-chat@1.1.0

## 1.2.7

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-gemini-cli@1.0.3

## 1.2.6

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.2.5

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-cline@1.0.3

## 1.2.3

### Patch Changes

- Updated dependencies [cdcdabb]
  - @molecule/api-agent-transcript-claude-code@1.0.1
  - @molecule/api-agent-transcript-codex@1.0.1
  - @molecule/api-agent-transcript-molecule-ide@1.0.1

## 1.2.2

### Patch Changes

- e5980ba: Widen the Pi peer range to `^1.0.0` — 1.2.1 pinned the optional peer to `1.0.1`, but the bond's source version is 1.0.0, so the range refused the only version that exists (and would refuse the first published one if it lands as 1.0.0).

## 1.2.1

### Patch Changes

- 843cc59: Make the Pi reader an optional dynamic import instead of a dependency: 1.2.0 shipped a hard dependency on `@molecule/api-agent-transcript-pi`, which is not yet published to the public registry, making every registry install of autodetect fail outright (E404 resolving the install graph). The Pi reader now joins `harnessReaders` only when the consuming project ships the bond itself.

## 1.2.0

### Minor Changes

- Recognizes and reads Pi session files and `pi --mode json` output.

### Patch Changes

- Updated dependencies
  - @molecule/api-agent-transcript-pi@1.0.0

## 1.1.2

### Patch Changes

- Depends on the Aider, Cline, Cursor, Gemini CLI and OpenCode readers at 1.0.1.

## 1.1.1

### Patch Changes

- Depends on the Copilot Chat and Markdown chat readers 1.0.1, which carry their compiled code.

## 1.1.0

### Minor Changes

- Also reads Gemini CLI, Cline / Roo Code, OpenCode, GitHub Copilot Chat, Cursor and Aider transcripts, and — tried last — any plain Markdown / text chat with User / Assistant markers. `harnessReaders` is the list without the generic reader.

## 1.0.1

### Patch Changes

- README leads with a complete, tested example that reads a post's transcript exports and attributes its paragraphs.
