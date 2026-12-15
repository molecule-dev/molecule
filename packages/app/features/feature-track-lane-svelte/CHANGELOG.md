# @molecule/app-feature-track-lane-svelte

## 1.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.2.0

### Minor Changes

- Moves and resizes clips with a single captured pointer contact, and no longer activates a clip when that contact is canceled or interrupted.
- Keep clip drags on the nearest drag host when web renderers are mixed and require `@molecule/app-ui` 1.9 or later.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-feature-track-lane-react`: the same exports and props, rendering the same DOM.
