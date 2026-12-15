# @molecule/app-note-card-svelte

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.6

### Patch Changes

- Fix layout, alignment, hit-target, and click-handling regressions across interactive feature rows, headers, overlays, and autocomplete options without introducing nested interactive controls.

## 1.1.5

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.4

### Patch Changes

- Use the shared React-compatible inline style helper.

## 1.1.3

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.2

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.1

### Patch Changes

- The yellow, green, blue, red and amber note colours now render as the theme's light tint of the matching tone, so the card and its text follow the app theme; any other colour is applied as given. With `onClick` set, a transparent native button covers the card and is named by the title or body, and the pinned label is translated.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-note-card-react`: the same exports and props, rendering the same DOM.
