# @molecule/app-markdown-react-markdown

## 2.2.0

### Minor Changes

- Ignore generated Playwright, coverage, cache, and staging directories in ESLint config, make Vite dev-server auto-open headless-safe, add browser-only `/component` and code-split `/lazy` entries to `@molecule/app-markdown-react-markdown`, add `createProvider()` to `@molecule/api-text-provenance-overlap`, and clarify runnable examples and JSDoc contracts across transcript, provenance, and margin-notes packages.

## 2.1.2

### Patch Changes

- The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
  `MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.

## 2.1.1

### Patch Changes

- Document importing `MarkdownContent` through the app bond barrel to keep concrete provider imports isolated.

## 2.1.0

### Minor Changes

- Export MarkdownContent React component for safe Markdown rendering without raw HTML injection.

## 2.0.0

### Major Changes

- `sanitize: false` now renders raw HTML in the source as elements (pass it only for trusted content) and still drops `javascript:` and `vbscript:` links; the provider also renders the shared markdown DOM: unique ids and a `toc` for every rendered heading, refused links and images as their text, `tel:` links, footnotes and task lists without class names, and `elementAttributes`, and a `components` entry that is not a component throws.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-markdown@1.0.1
