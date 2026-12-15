# @molecule/app-forum-thread-row-svelte

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.5

### Patch Changes

- Fix layout, alignment, hit-target, and click-handling regressions across interactive feature rows, headers, overlays, and autocomplete options without introducing nested interactive controls.

## 1.1.4

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.3

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.1

### Patch Changes

- The pin and lock marker labels and the votes, replies and views text go through i18n, with the locale bond carrying them in every language. With a click handler the whole row becomes one native button named by the thread title, so Enter and Space activate it.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-forum-thread-row-react`: the same exports and props, rendering the same DOM.
