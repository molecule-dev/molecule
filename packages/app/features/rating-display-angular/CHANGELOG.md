# @molecule/app-rating-display-angular

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- Accessible labels are translated through `useTranslation()` and follow a locale switch: the rating label and, in interactive mode, each star's "Rate N of M" button label. The stars now sit in a labelled group, so the rate buttons keep their pressed state for assistive technology instead of being hidden under an image role.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-rating-display-react`: the same exports and props, rendering the same DOM.
