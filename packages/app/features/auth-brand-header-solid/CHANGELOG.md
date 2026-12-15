# @molecule/app-auth-brand-header-solid

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.0

### Minor Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 1.1.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.2

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.

## 1.1.1

### Patch Changes

- The brand header follows a child list rendered through a `<For>` as it grows or empties, and renders an empty list instead of the preset, as React does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-auth-brand-header-react`: the same exports and props, rendering the same DOM.
