# @molecule/app-order-timeline-svelte

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.5

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.4

### Patch Changes

- Use the shared React-compatible inline style helper.

## 1.1.3

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.1

### Patch Changes

- Color milestone dots and connectors with the theme's tones instead of fixed colors, as the React package does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-order-timeline-react`: the same exports and props, rendering the same DOM.
