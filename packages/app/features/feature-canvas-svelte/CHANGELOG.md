# @molecule/app-feature-canvas-svelte

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.0

### Minor Changes

- Expose portable canvas contacts and content tool gestures while preserving browser pointer callbacks.

### Patch Changes

- Accepts the next major version of the framework binding.
- Updated dependencies
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.3.0
  - @molecule/app-canvas-logic@1.1.0

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-feature-canvas-react`: the same exports and props, rendering the same DOM.
