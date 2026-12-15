# @molecule/app-photo-lightbox-angular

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

- The lightbox opens as a kit modal: Escape closes only the top dialog, arrow keys move between photos, and focus returns to the opener. Requires `@molecule/app-angular` 3.13.0, `@molecule/app-ui` 1.10.0 and `@molecule/app-ui-angular` 1.7.0 or later.

## 1.1.1

### Patch Changes

- A closed lightbox leaves no empty element behind once it is removed.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-photo-lightbox-react`: the same exports and props, rendering the same DOM.
