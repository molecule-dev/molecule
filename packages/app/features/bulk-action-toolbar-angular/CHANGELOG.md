# @molecule/app-bulk-action-toolbar-angular

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.4

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.3

### Patch Changes

- A hidden toolbar leaves no empty element behind once it is removed.

## 1.1.2

### Patch Changes

- Fixes the code examples in the package docs so each one compiles as written.

## 1.1.1

### Patch Changes

- The toolbar's accessible name is looked up through the `bulkActions.aria.toolbar` translation key instead of a fixed English string, so it follows the active language. The locale bond adds that key in every language.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-bulk-action-toolbar-react`: the same exports and props, rendering the same DOM.
