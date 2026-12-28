# @molecule/app-margin-notes-svelte

## 1.5.0

### Minor Changes

- Add first-target desktop alignment across HTML and framework margin notes packages plus clean disposal lifecycle in margin-notes-html, project-scoped browser readiness checks and structured launch diagnostics to Playwright E2E and fixtures, and hardened header model extraction plus verified transcript format examples across agent transcript readers.

## 1.4.3

### Patch Changes

- Align desktop margin-note gutters with `marginTop` instead of `paddingTop` and drop redundant switch touch-target overrides.

## 1.4.2

### Patch Changes

- Match MarginNotes container width gap (2rem) to its flex gap, expose data-has-notes on the root element, and clarify Markdown transcript export and committed summary cache usage in package documentation.

## 1.4.1

### Patch Changes

- Align margin notes to inner content headings past decorative marks and wrappers, clear empty-section phone panels and support block tap-to-pin in React, add optional barLabel in margin-notes-html, and avoid dynamic import.meta.env access in app-ui-tailwind SSR.

## 1.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.3.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.3.1

### Patch Changes

- Serialize inline styles through `@molecule/app-inline-style-dom`.
- Updated dependencies
  - @molecule/app-inline-style-dom@1.2.0

## 1.3.0

### Minor Changes

- Share the web UI kit’s hover gesture so a touch and its compatibility mouse events leave notes unhighlighted.

## 1.2.0

### Minor Changes

- Aligns each notes column to the block its own document rendered, follows the reader inside a nested scroller, ignores a touch tap as a hover, and accepts `webStyle` and `style.coverImage` on the outer wrapper.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-margin-notes-react`: the same exports and props, rendering the same DOM.
