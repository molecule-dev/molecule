# @molecule/app-listing-card-solid

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.1

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.
- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.2.0

### Minor Changes

- Add the `toggle` prop: a counted, server-backed toggle after the card's content, as `@molecule/app-listing-card-react` renders it.

### Patch Changes

- Event handler parameters are typed with the kit event types from `@molecule/app-ui`, so they accept the event every UI kit passes.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-listing-card-react`: the same exports and props, rendering the same DOM.
