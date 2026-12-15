# @molecule/app-contact-display-solid

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.4

### Patch Changes

- Fix layout, alignment, hit-target, and click-handling regressions across interactive feature rows, headers, overlays, and autocomplete options without introducing nested interactive controls.

## 1.1.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.2

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.1

### Patch Changes

- With `onClick` set, a transparent native button covers the whole row, named by the contact name, so a click, Enter or Space activates the contact. The mail and phone links and the `actions` slot sit above that button and keep their own clicks; in the Angular port the handler now takes no click event.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-contact-display-react`: the same exports and props, rendering the same DOM.
