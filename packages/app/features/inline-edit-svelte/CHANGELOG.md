# @molecule/app-inline-edit-svelte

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

- The editor field's fallback accessible label is now looked up through i18n, so it follows the app's locale instead of staying in English. The locale bond adds the `inlineEdit.aria.edit` key in every language.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-inline-edit-react`: the same exports and props, rendering the same DOM.
