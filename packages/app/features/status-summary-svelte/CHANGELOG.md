# @molecule/app-status-summary-svelte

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

- Status banners and badges take their colours from the theme's success, warning, error and info tones instead of fixed hex values. The status labels are looked up through literal translation keys, which the common locale bond now provides in every language.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-status-summary-react`: the same exports and props, rendering the same DOM.
