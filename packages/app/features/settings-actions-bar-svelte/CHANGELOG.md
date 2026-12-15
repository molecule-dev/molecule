# @molecule/app-settings-actions-bar-svelte

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.0

### Minor Changes

- Add optional layout, rendering, and keyboard-navigation customization props across UI feature packages in React, Angular, Solid, Svelte, and Vue while preserving default rendering.

## 1.1.4

### Patch Changes

- Guard non-finite numbers and invalid dates across countdown, currency, amount-input, mini-calendar, and settings-actions-bar components

## 1.1.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.2

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-settings-actions-bar-react`: the same exports and props, rendering the same DOM.
