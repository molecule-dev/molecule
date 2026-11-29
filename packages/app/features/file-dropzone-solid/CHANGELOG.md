# @molecule/app-file-dropzone-solid

## 2.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 2.0.0

### Major Changes

- File selection and rejection callbacks now receive `readonly PickedFile[]` for portable uploads.

## 1.1.2

### Patch Changes

- A `maxSize` of 0 now rejects any nonempty file, a click opens the chooser once, the same file can be chosen again, and `accept` matches MIME types in any case. Requires `@molecule/app-filesystem` 1.1.0 or later.

## 1.1.1

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.
- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-file-dropzone-react`: the same exports and props, rendering the same DOM.
