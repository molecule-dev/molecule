# @molecule/app-pricing-page-vue

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.3

### Patch Changes

- Bind DOMPurify lazily with fail-closed SSR sanitization and listener cleanup in Quill, block backslash protocol-relative URLs in push-sw, and validate checkout redirect URLs across billing and pricing-page bindings.

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-pricing-page-react`: the same exports and props, rendering the same DOM.
