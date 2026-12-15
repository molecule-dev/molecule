# @molecule/app-onboarding-modal-svelte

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

- The dialog is named after the current step's title through `aria-labelledby`, so screen readers announce which step is showing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-onboarding-modal-react`: the same exports and props, rendering the same DOM.
