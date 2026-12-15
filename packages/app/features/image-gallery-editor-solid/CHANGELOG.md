# @molecule/app-image-gallery-editor-solid

## 2.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 2.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 2.0.0

### Major Changes

- The gallery passes `readonly PickedFile[]` to `onPickFiles` and automatically releases its local previews.

## 1.1.1

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.
- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-image-gallery-editor-react`: the same exports and props, rendering the same DOM.
