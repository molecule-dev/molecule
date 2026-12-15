# @molecule/app-mini-calendar-angular

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.3

### Patch Changes

- Guard non-finite numbers and invalid dates across countdown, currency, amount-input, mini-calendar, and settings-actions-bar components

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- Weekday and month names follow the app's active locale when the `locale` prop is omitted, and an explicit locale still wins. The previous- and next-month buttons' labels are translated through `@molecule/app-locales-mini-calendar`, with English defaults.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-mini-calendar-react`: the same exports and props, rendering the same DOM.
