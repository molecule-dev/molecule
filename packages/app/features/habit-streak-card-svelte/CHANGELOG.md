# @molecule/app-habit-streak-card-svelte

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.1

### Patch Changes

- The heatmap strip and its day squares take their accessible labels from the locale bond, which adds the strip label and the `date: count` tooltip in every language. The strip is marked as one group and each square as an image, so screen readers announce them correctly.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-habit-streak-card-react`: the same exports and props, rendering the same DOM.
