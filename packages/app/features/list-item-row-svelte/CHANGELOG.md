# @molecule/app-list-item-row-svelte

## 1.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.3.0

### Minor Changes

- Add optional layout, rendering, and keyboard-navigation customization props across UI feature packages in React, Angular, Solid, Svelte, and Vue while preserving default rendering.

## 1.2.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.2

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.2.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.2.0

### Minor Changes

- Add the `toggle` prop: a row toggle renders as its own button beside the actions, as in `@molecule/app-list-item-row-react`.

## 1.1.1

### Patch Changes

- The row's open action sits on a transparent native button covering the whole row, named by the title, so keyboard and mouse users get the same action while the actions slot keeps its own clicks. `selected` now sets `aria-current="true"` instead of `aria-selected`.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-list-item-row-react`: the same exports and props, rendering the same DOM.
