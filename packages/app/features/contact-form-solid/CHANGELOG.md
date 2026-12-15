# @molecule/app-contact-form-solid

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.4

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.3

### Patch Changes

- A node prop is created once where the component renders it, so components inside it keep their state.

## 1.1.2

### Patch Changes

- Type the input handlers with Solid's own event types.

## 1.1.1

### Patch Changes

- The fields' accessible labels and the fallback failure message now come from translation keys instead of fixed English text, so they follow the active locale. The contact-form locale bond adds those keys in every language.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-contact-form-react`: the same exports and props, rendering the same DOM.
