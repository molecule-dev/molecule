# @molecule/app-tag-input-svelte

## 1.5.0

### Minor Changes

- Pass clicked submitter data and metadata to Form and FormArea handlers, fix Pagination navigation on empty pages past totalPages, forward FormField ARIA attributes in TagInput across all frameworks, add containerClassName to AppShellLayout across all frameworks, and expand UI styling and composition docs.

## 1.4.1

### Patch Changes

- Forward id, aria-label, and aria-labelledby onto TagInput across all five UI frameworks and add concise runnable Quick Start examples for margin notes, agent transcripts, and text provenance packages.

## 1.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.3.0

### Minor Changes

- Add optional layout, rendering, and keyboard-navigation customization props across UI feature packages in React, Angular, Solid, Svelte, and Vue while preserving default rendering.

## 1.2.2

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 1.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.0

### Minor Changes

- Keeps the draft when the input method confirms Enter with legacy key code 229, adds a `fieldProps` text-field binding to `useTagInput`, and takes the chip's remove glyph from the `tagChip.removeGlyph` translation.

## 1.1.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.1

### Patch Changes

- Let saved tag lists carry the page’s accessible label and native list attributes, as the React package does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-tag-input-react`: the same exports and props, rendering the same DOM.
