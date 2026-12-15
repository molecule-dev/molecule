# @molecule/app-notification-badge-svelte

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.4

### Patch Changes

- The class map gains `statusDotNeutral`, the fill of a neutral status dot, so the notification badge and the status badge take every colour they draw from the class map and render as before.

## 1.1.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.2

### Patch Changes

- Use the shared React-compatible inline style helper.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-notification-badge-react`: the same exports and props, rendering the same DOM.
